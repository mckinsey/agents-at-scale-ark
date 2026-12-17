"""Kubernetes MCP servers API endpoints."""
import logging

from fastapi import APIRouter, Depends, Query, Request
from typing import Optional
from ark_sdk.models.mcp_server_v1alpha1 import MCPServerV1alpha1
from ark_sdk.models.mcp_server_v1alpha1_spec import MCPServerV1alpha1Spec
from ark_sdk.impersonation import ImpersonationConfig
from ark_sdk.labels import with_name_label
from ark_sdk.secret_scope import SecretScope

from ...core.k8s_clients import with_ark_client

from ...auth.dependencies import get_impersonation_config
from ...auth.secret_scope import get_secret_scope
from ...services.personal_secret_refs import enforce_personal_secret_refs

from ...models.mcp_servers import (
    MCPServerResponse,
    MCPServerListResponse,
    MCPServerCreateRequest,
    MCPServerUpdateRequest,
    MCPServerDetailResponse,
    MCPServerAuthorization,
    MCPServerAddressSource,
)
from ...models.common import AvailabilityStatus, extract_availability_from_conditions
from .exceptions import handle_k8s_errors
from ...constants.query_param_descriptions import NAMESPACE_DESCRIPTION
from .pagination import PaginationParams

logger = logging.getLogger(__name__)

router = APIRouter(
    prefix="/mcp-servers", tags=["mcp-servers"])

# CRD configuration
VERSION = "v1alpha1"


def _build_authorization(
    status: dict, spec: dict
) -> Optional[MCPServerAuthorization]:
    """Build the authorization block from status.authorization.

    Returns None when status.authorization is absent. Never includes token or
    Secret material.
    """
    authorization = status.get("authorization")
    if not authorization:
        return None
    spec_authorization = (spec or {}).get("authorization") or {}
    return MCPServerAuthorization(
        state=authorization.get("state"),
        resourceName=authorization.get("resourceName"),
        expiresAt=authorization.get("expiresAt"),
        machineManaged=bool(spec_authorization.get("clientCredentials")),
    )

def mcp_server_to_response(mcp_server: dict) -> MCPServerResponse:
    """Convert a Kubernetes MCPServer CR to a response model."""
    metadata = mcp_server.get("metadata", {})
    spec = mcp_server.get("spec", {})
    status = mcp_server.get("status", {})
    resolved_address = status.get("resolvedAddress")
    conditions = status.get("conditions", [])
    availability = extract_availability_from_conditions(conditions, "Available")
    #discovering = None
    status_message = None

    if availability == AvailabilityStatus.FALSE:
        available_cond = next(filter(lambda c: c.get("type") == "Available", conditions))
        if available_cond:
            status_message = available_cond.get("message")
    
    return MCPServerResponse(
        name=metadata.get("name", ""),
        namespace=metadata.get("namespace", ""),
        status_message=status_message,
        address=resolved_address,
        labels=metadata.get("labels"),
        annotations=metadata.get("annotations"),
        transport=spec.get("transport"),
        available=availability,
        tool_count=status.get("toolCount"),
        authorization=_build_authorization(status, spec),
        header_names=[
            header["name"]
            for header in spec.get("headers") or []
            if isinstance(header, dict) and header.get("name")
        ],
    )


def mcp_server_to_detail_response(mcp_server: dict) -> MCPServerDetailResponse:
    """Convert a Kubernetes MCPServer CR to a detailed response model."""
    metadata = mcp_server.get("metadata", {})
    spec = mcp_server.get("spec", {})
    status = mcp_server.get("status", {})
    conditions = status.get("conditions", [])
    availability = extract_availability_from_conditions(conditions, "Available")
    headers = spec.get("headers", [])
    address_spec = spec.get("address")
    logger.info(f"Spec: {status}")
    return MCPServerDetailResponse(
        name=metadata.get("name", ""),
        namespace=metadata.get("namespace", ""),
        description=spec.get("description"),
        labels=metadata.get("labels"),
        headers=headers,
        annotations=metadata.get("annotations"),
        available=availability,
        status=status,
        address=status.get("resolvedAddress"),
        address_source=MCPServerAddressSource(**address_spec) if address_spec else None,
        transport=spec.get("transport"),
        tool_count=status.get("toolCount"),
        authorization=_build_authorization(status, spec),
    )


@router.get("", response_model=MCPServerListResponse)
@handle_k8s_errors(operation="list", resource_type="mcp server")
async def list_mcp_servers(request: Request, namespace: Optional[str] = Query(None, description=NAMESPACE_DESCRIPTION), pagination: PaginationParams = Depends(PaginationParams), impersonation: Optional[ImpersonationConfig] = Depends(get_impersonation_config)) -> MCPServerListResponse:
    """
    List a page of MCPServer CRs in a namespace.

    Args:
        namespace: The namespace to list MCP servers from
        pagination: limit and continue token for server-side pagination

    Returns:
        MCPServerListResponse: One page of MCP servers plus the continuation token
    """
    async with with_ark_client(namespace, VERSION, impersonation=impersonation) as ark_client:
        page = await ark_client.mcpservers.a_list_page(
            limit=pagination.limit, continue_token=pagination.continue_token
        )

        mcp_server_list = [
            mcp_server_to_response(mcp_server.to_dict()) for mcp_server in page.items
        ]

        return MCPServerListResponse(
            items=mcp_server_list,
            count=len(mcp_server_list),
            continue_token=page.continue_token,
            remaining_item_count=page.remaining_item_count,
        )


@router.post("", response_model=MCPServerDetailResponse, include_in_schema=True)
@handle_k8s_errors(operation="create", resource_type="mcp server")
async def create_mcp_server(request: Request, body: MCPServerCreateRequest, namespace: Optional[str] = Query(None, description=NAMESPACE_DESCRIPTION), impersonation: Optional[ImpersonationConfig] = Depends(get_impersonation_config), secret_scope: SecretScope = Depends(get_secret_scope)) -> MCPServerDetailResponse:
    """
    Create a new MCPServer CR.
    
    Args:
        namespace: The namespace to create the MCP server in
        body: The MCP server creation request
        
    Returns:
        MCPServerDetailResponse: The created MCP server details
    """
    async with with_ark_client(namespace, VERSION, impersonation=impersonation) as ark_client:
        # Build the MCP server spec
        mcp_server_spec = body.spec.model_dump(exclude_none=True)
        # Create the MCPServerV1alpha1 object
        mcp_server_resource = MCPServerV1alpha1(
            metadata={
                "name": body.name,
                "namespace": namespace,
                "labels": with_name_label(body.labels, body.name),
                "annotations": body.annotations
            },
            spec=MCPServerV1alpha1Spec(**mcp_server_spec)
        )
        
        await enforce_personal_secret_refs(
            mcp_server_resource.to_dict()["spec"], namespace=namespace, caller_scope=secret_scope
        )
        created_mcp_server = await ark_client.mcpservers.a_create(mcp_server_resource)
        return mcp_server_to_detail_response(created_mcp_server.to_dict())


@router.get("/{mcp_server_name}", response_model=MCPServerDetailResponse)
@handle_k8s_errors(operation="get", resource_type="mcp server")
async def get_mcp_server(request: Request, mcp_server_name: str, namespace: Optional[str] = Query(None, description=NAMESPACE_DESCRIPTION), impersonation: Optional[ImpersonationConfig] = Depends(get_impersonation_config)) -> MCPServerDetailResponse:
    """
    Get a specific MCPServer CR by name.
    
    Args:
        namespace: The namespace to get the MCP server from
        mcp_server_name: The name of the MCP server
        
    Returns:
        MCPServerDetailResponse: The MCP server details
    """
    async with with_ark_client(namespace, VERSION, impersonation=impersonation) as ark_client:
        mcp_server = await ark_client.mcpservers.a_get(mcp_server_name)
        
        return mcp_server_to_detail_response(mcp_server.to_dict())


@router.put("/{mcp_server_name}", response_model=MCPServerDetailResponse, include_in_schema=False)
@handle_k8s_errors(operation="update", resource_type="mcp server")
async def update_mcp_server(request: Request, mcp_server_name: str, body: MCPServerUpdateRequest, namespace: Optional[str] = Query(None, description=NAMESPACE_DESCRIPTION), impersonation: Optional[ImpersonationConfig] = Depends(get_impersonation_config), secret_scope: SecretScope = Depends(get_secret_scope)) -> MCPServerDetailResponse:
    """
    Update a MCPServer CR by name.
    
    Args:
        namespace: The namespace containing the MCP server
        mcp_server_name: The name of the MCP server
        body: The MCP server update request
        
    Returns:
        MCPServerDetailResponse: The updated MCP server details
    """
    async with with_ark_client(namespace, VERSION, impersonation=impersonation) as ark_client:
        # Get the existing MCP server first
        existing_mcp_server = await ark_client.mcpservers.a_get(mcp_server_name)
        existing_dict = existing_mcp_server.to_dict()
        
        # Update metadata if provided
        if body.labels is not None:
            existing_dict["metadata"]["labels"] = body.labels
        if body.annotations is not None:
            existing_dict["metadata"]["annotations"] = body.annotations
        existing_dict["metadata"]["labels"] = with_name_label(
            existing_dict["metadata"].get("labels"), mcp_server_name
        )
            
        # Update spec if provided. Merge the request's fields into the stored
        # spec so fields the request model does not carry (authorization,
        # pollInterval, timeout, toolCallTimeout) are preserved.
        if body.spec is not None:
            existing_spec = existing_dict.get("spec") or {}
            existing_spec.update(body.spec.model_dump(exclude_none=True))
            existing_dict["spec"] = existing_spec
        
        # Update the MCP server
        updated_resource = MCPServerV1alpha1(**existing_dict)
        
        await enforce_personal_secret_refs(
            updated_resource.to_dict()["spec"], namespace=namespace, caller_scope=secret_scope
        )
        updated_mcp_server = await ark_client.mcpservers.a_update(updated_resource)
        
        return mcp_server_to_detail_response(updated_mcp_server.to_dict())


@router.delete("/{mcp_server_name}", status_code=204)
@handle_k8s_errors(operation="delete", resource_type="mcp server")
async def delete_mcp_server(request: Request, mcp_server_name: str, namespace: Optional[str] = Query(None, description=NAMESPACE_DESCRIPTION), impersonation: Optional[ImpersonationConfig] = Depends(get_impersonation_config)) -> None:
    """
    Delete a MCPServer CR by name.
    
    Args:
        namespace: The namespace containing the MCP server
        mcp_server_name: The name of the MCP server
    """
    async with with_ark_client(namespace, VERSION, impersonation=impersonation) as ark_client:
        await ark_client.mcpservers.a_delete(mcp_server_name)
