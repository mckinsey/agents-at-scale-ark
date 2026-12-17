"""A2A Proxy routes for making agent to agent comunication accesible from outside """
import logging
import os
from ark_api.utils.ark_services import get_headers
from ark_sdk.k8s import get_context
from ....core.k8s_clients import with_ark_client
from kubernetes_asyncio import client
from typing import Optional
import httpx

from fastapi import APIRouter, Depends, Query, Request, Response, HTTPException
from ark_sdk.impersonation import ImpersonationConfig

from ....auth.dependencies import get_impersonation_config

from ..client_utils import get_impersonating_api_client
from ..exceptions import handle_k8s_errors
from ....models.models import ServiceListResponse
from ....utils.file_gateway_security import (
    is_file_gateway_download,
    is_file_gateway_upload,
    sanitize_file_gateway_upload,
    secure_file_gateway_download,
)
from ....utils.ssrf import BlockedURLError, guarded_transport, validate_proxy_target
from .proxy_resources import Resource

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/proxy", tags=["proxy"])

PROXY_TIMEOUT = float(os.getenv('PROXY_TIMEOUT', '10.0'))
DEFAULT_MAX_UPLOAD_BYTES = 1024 * 1024
PROXY_MAX_UPLOAD_BYTES = int(os.getenv('PROXY_MAX_UPLOAD_BYTES', str(DEFAULT_MAX_UPLOAD_BYTES)))

# CRD configuration
VERSION_A2A = "v1prealpha1"
VERSION_MCP = "v1alpha1"
VERSION = "v1"

async def _get_a2a_server_address(a2a_server_name: str,
    namespace: Optional[str] = None, impersonation: Optional[ImpersonationConfig] = None) -> tuple[str, dict]:
    """Collect A2A Server details from ark resources. If A2A Server requires 
        particular headers, they will be collected and provided back.
    Args:
        a2a_server_name: name of A2A Server inside ark
        namespace: name of namespace where A2A server resource is located in. 
            If no namespace is provided, default will be used

    Returns:
        (mcp_endpoint, headers_required_by_mcp)
    """
    try:
        async with with_ark_client(namespace, VERSION_A2A, impersonation=impersonation) as ark_client:
            a2a_server = await ark_client.a2aservers.a_get(a2a_server_name)
            a2a_dict = a2a_server.to_dict()
            status = a2a_dict.get("status", {})
            resolved_address = status.get("lastResolvedAddress")
            spec = a2a_dict.get("spec", {})
            headers = {}
            await get_headers(spec, headers, namespace, impersonation)
            if not resolved_address:
                raise HTTPException(
                    status_code=500,
                    detail=f"A2A server '{a2a_server_name}' has no resolved address"
                )

            return resolved_address, headers
    except Exception as e:
        if isinstance(e, HTTPException):
            raise e
        logger.error(f"Failed to resolve A2A server '{a2a_server_name}': {e}")
        raise HTTPException(status_code=400, detail=f"Invalid resource a2a {a2a_server_name}")
    
async def _get_mcp_server_address(mcp_server_name: str,
    namespace: Optional[str] = None, impersonation: Optional[ImpersonationConfig] = None) -> tuple[str, dict]:
    """Collect MCP Resource details from ark resources. If MCP Server requires 
        particular headers, they will be collected and provided back.
    Args:
        mcp_server_name: name of MCP Server inside ark
        namespace: name of namespace where MCP server resource is located in. 
            If no namespace is provided, default will be used

    Returns:
        (mcp_endpoint, headers_required_by_mcp)
    """
    try:
        async with with_ark_client(namespace, VERSION_MCP, impersonation=impersonation) as ark_client:
            mcp_server = await ark_client.mcpservers.a_get(mcp_server_name)
            mcp_dict = mcp_server.to_dict()
            status = mcp_dict.get("status", {})
            resolved_address = status.get("resolvedAddress")
            spec = mcp_dict.get("spec", {})
            headers = {}
            await get_headers(spec, headers, namespace, impersonation)

            if not resolved_address:
                raise HTTPException(
                    status_code=500,
                    detail=f"MCP server '{mcp_server_name}' has no resolved address"
                )
            return resolved_address, headers
    except Exception as e:
        if isinstance(e, HTTPException):
            raise e
        logger.error(f"Failed to resolve MCP server '{mcp_server_name}': {e}")
        raise HTTPException(status_code=400, detail=f"Invalid resource mcp {mcp_server_name}")

async def _read_body_capped(request: Request, max_bytes: int) -> bytes:
    """Read the request body, refusing anything over max_bytes.

    The Content-Length check rejects an honest oversized upload before a byte is
    buffered; the running total then covers a chunked or understated request, where
    the header cannot be trusted.
    """
    detail = f"Upload exceeds the maximum allowed size of {max_bytes} bytes"
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > max_bytes:
        raise HTTPException(status_code=413, detail=detail)

    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        total += len(chunk)
        if total > max_bytes:
            raise HTTPException(status_code=413, detail=detail)
        chunks.append(chunk)
    return b"".join(chunks)


async def _proxy_request(
    target_url: str,
    request: Request,
    headers_to_forward: Optional[dict] = None,
    *,
    file_gateway_server: Optional[str] = None,
    file_gateway_path: Optional[str] = None,
) -> Response:
    """Proxy an HTTP request to a target URL and provide back the response.
    
    Args:
        target_url: endpoint where the request will be forwarded to 
        request: the whole request to forward
        headers_to_forward: dictionary of headers to add at the request's headers before forwarding it

    Returns:
        Response: Proxied response from the target endpoing
    """
    try:
        await validate_proxy_target(target_url)
    except BlockedURLError as e:
        raise HTTPException(status_code=400, detail=f"target address not allowed: {e}") from e

    # Prepare headers to forward (exclude hop-by-hop headers)
    headers = {}
    req_ignore_headers = ["host", "content-length", "authorization"]
    hop_by_hop_headers = [
        "connection", "keep-alive", "proxy-authenticate",
        "proxy-authorization", "te", "trailers", "transfer-encoding", "upgrade"   
    ]
    # Response-only: httpx decodes the body, so the upstream encoding and length no
    # longer describe it. Dropping both lets Starlette recompute the length.
    # Not applied to the request, where content-encoding still describes the body we forward.
    resp_ignore_headers = ["content-encoding", "content-length"]
    
    
    for header_name, header_value in request.headers.items():
        header_lower = header_name.lower()
        if header_lower not in hop_by_hop_headers and header_lower not in req_ignore_headers:
            headers[header_name] = header_value
    
    # Add any additional headers from server spec (e.g., auth headers)
    if headers_to_forward:
        headers.update(headers_to_forward)
    
    is_upload = bool(
        file_gateway_server
        and file_gateway_path
        and is_file_gateway_upload(file_gateway_server, request.method, file_gateway_path)
    )
    if is_upload:
        body = await _read_body_capped(request, PROXY_MAX_UPLOAD_BYTES)
        body = sanitize_file_gateway_upload(body, request.headers.get("content-type"))
    else:
        body = await request.body()

    timeout = httpx.Timeout(
        timeout=PROXY_TIMEOUT,
        read=None,
        write=None,
    )
    async with httpx.AsyncClient(timeout=timeout, transport=guarded_transport()) as client:
        try:
            response = await client.request(  # NOSONAR - URL validated by Resource enum and K8s CRD lookup
                method=request.method,
                url=target_url,
                headers=headers,
                content=body if body else None,
                params=dict(request.query_params) if request.query_params else None
            )
            response_content = response.content
            response_headers = {
                key: value for key, value in response.headers.items()
                if key.lower() not in hop_by_hop_headers
                and key.lower() not in resp_ignore_headers
            }
            # Only a 2xx body is the file; sanitizing a JSON error would mask its status.
            if (
                file_gateway_server
                and file_gateway_path
                and 200 <= response.status_code < 300
                and is_file_gateway_download(
                    file_gateway_server, request.method, file_gateway_path
                )
            ):
                response_content, response_headers = secure_file_gateway_download(
                    response_content,
                    response_headers,
                    file_gateway_path,
                )

            return Response(
                content=response_content,
                status_code=response.status_code,
                headers=response_headers,
                media_type=response_headers.get("content-type"),
            )
        except httpx.RequestError as e:
            logger.error(f"Proxy request failed: {e}")
            raise HTTPException(
                status_code=502,
                detail=f"Failed to proxy request to server: {str(e)}"
            )

@router.get("/services", response_model=ServiceListResponse)
async def list_services(
    namespace: Optional[str] = Query(None, description="Namespace for this request (defaults to current context)"),
    impersonation: Optional[ImpersonationConfig] = Depends(get_impersonation_config)
) -> ServiceListResponse:
    """List services available for proxying in the current namespace."""
    if namespace is None:
        namespace = get_context()["namespace"]

    async with get_impersonating_api_client(impersonation) as api_client:
        v1 = client.CoreV1Api(api_client)
        services = await v1.list_namespaced_service(namespace=namespace)
        service_names = [svc.metadata.name for svc in services.items]
        return ServiceListResponse(services=service_names)

@handle_k8s_errors(operation="get", resource_type="service")
async def _check_service_access(service_name: str, namespace: str, impersonation: Optional[ImpersonationConfig]) -> None:
    """Gate the plain-service proxy on the user's RBAC, same as proxy_services."""
    async with get_impersonating_api_client(impersonation) as api_client:
        v1 = client.CoreV1Api(api_client)
        await v1.read_namespaced_service(name=service_name, namespace=namespace)


@router.options("/{resource}/{server_name}")
@router.post("/{resource}/{server_name}")
@router.get("/{resource}/{server_name}")
async def proxy_server(
    resource: Resource,
    server_name: str,
    request: Request,
    namespace: Optional[str] = Query(None, description="Namespace for this request (defaults to current context)"),
    impersonation: Optional[ImpersonationConfig] = Depends(get_impersonation_config),
) -> Response:
    """
    Proxy requests to a specific resource inside your agentic cluster.
    The goal is to expose over public internet your agentic resources in
    order to perform testing of the resource itself.

    Args:
        server_name: Name of the agentic resource. Supported only a2a and mcp.
        path: Remaining path after the server name (will be forwarded as-is)
        request: The incoming FastAPI request
        namespace: The namespace containing the agentic resource

    Returns:
        Response: Proxied response from the agentic resource
    """
    if resource == Resource.A2A:
        resource_url, additional_headers = await _get_a2a_server_address(server_name, namespace, impersonation=impersonation)
    elif resource == Resource.MCP:
        resource_url, additional_headers = await _get_mcp_server_address(server_name, namespace, impersonation=impersonation)
    else:
        if namespace is None:
            namespace = get_context()["namespace"]
        await _check_service_access(service_name=server_name, namespace=namespace, impersonation=impersonation)
        resource_url = f"http://{server_name}.{namespace}.svc.cluster.local"  # NOSONAR - in-cluster traffic
        additional_headers = {}

    logger.info(f"Forwarding at {request.method} {resource_url}")
    return await _proxy_request(resource_url, request, additional_headers)


@router.options("/{resource}/{server_name}/{path:path}")
@router.get("/{resource}/{server_name}/{path:path}")
@router.post("/{resource}/{server_name}/{path:path}")
async def proxy_server_path(resource: Resource,
    server_name: str,
    request: Request,
    path: str,
    namespace: Optional[str] = Query(None, description="Namespace for this request (defaults to current context)"),
    impersonation: Optional[ImpersonationConfig] = Depends(get_impersonation_config)):

    if resource == Resource.A2A:
        resource_url, additional_headers = await _get_a2a_server_address(server_name, namespace, impersonation=impersonation)
    elif resource == Resource.MCP:
        resource_url, additional_headers = await _get_mcp_server_address(server_name, namespace, impersonation=impersonation)
    else:
        if namespace is None:
            namespace = get_context()["namespace"]
        await _check_service_access(service_name=server_name, namespace=namespace, impersonation=impersonation)
        resource_url = f"http://{server_name}.{namespace}.svc.cluster.local"  # NOSONAR - in-cluster traffic
        additional_headers = {}

    # NOSONAR - path is validated by FastAPI routing and appended to validated resource_url
    resource_url = f"{resource_url}/{path}" if resource_url[-1]!= "/" \
        else f"{resource_url}{path}"
    logger.info(f"Forwarding at {request.method} {resource_url}")
    file_gateway_server = server_name if resource == Resource.SERVICES else None
    return await _proxy_request(
        resource_url,
        request,
        additional_headers,
        file_gateway_server=file_gateway_server,
        file_gateway_path=path,
    )

@router.delete("/services/{service_name}/{api_path:path}")
@router.patch("/services/{service_name}/{api_path:path}")
@router.head("/services/{service_name}/{api_path:path}")
async def proxy_services(
    service_name: str,
    api_path: str,
    request: Request,
    namespace: Optional[str] = Query(None, description="Namespace for this request (defaults to current context)"),
    impersonation: Optional[ImpersonationConfig] = Depends(get_impersonation_config),
) -> Response:
    """Proxy DELETE, PATCH, HEAD requests to other services in the cluster."""
    if namespace is None:
        namespace = get_context()["namespace"]

    await _check_service_access(service_name=service_name, namespace=namespace, impersonation=impersonation)

    resource_url = f"http://{service_name}.{namespace}.svc.cluster.local/{api_path}"  # NOSONAR - in-cluster traffic
    return await _proxy_request(resource_url, request)
