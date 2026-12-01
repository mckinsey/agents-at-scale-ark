"""Kubernetes tools API endpoints."""
import logging

from fastapi import APIRouter, Depends, Query, Request
from typing import Optional
from ark_sdk.models.tool_v1alpha1 import ToolV1alpha1
from ark_sdk.models.tool_v1alpha1_spec import ToolV1alpha1Spec
from ark_sdk.impersonation import ImpersonationConfig
from ark_sdk.secret_scope import SecretScope

from ...core.k8s_clients import with_ark_client

from ...auth.dependencies import get_impersonation_config
from ...auth.secret_scope import get_secret_scope
from ...services.personal_secret_refs import enforce_personal_secret_refs

from ...models.tools import (
    ToolResponse,
    ToolListResponse,
    ToolCreateRequest,
    ToolUpdateRequest,
    ToolDetailResponse
)
from .exceptions import handle_k8s_errors
from ...constants.query_param_descriptions import NAMESPACE_DESCRIPTION
from .pagination import PaginationParams

logger = logging.getLogger(__name__)

router = APIRouter(
    prefix="/tools", tags=["tools"])

# CRD configuration
VERSION = "v1alpha1"

def tool_to_response(tool: dict) -> ToolResponse:
    """Convert a Kubernetes Tool CR to a response model."""
    metadata = tool.get("metadata", {})
    spec = tool.get("spec", {})
    
    return ToolResponse(
        name=metadata.get("name", ""),
        namespace=metadata.get("namespace", ""),
        description=spec.get("description"),
        labels=metadata.get("labels"),
        annotations=metadata.get("annotations"),
        type=spec.get("type"),
        approval=spec.get("approval")
    )


def tool_to_detail_response(tool: dict) -> ToolDetailResponse:
    """Convert a Kubernetes Tool CR to a detailed response model."""
    metadata = tool.get("metadata", {})
    spec = tool.get("spec", {})
    status = tool.get("status", {})
    
    return ToolDetailResponse(
        name=metadata.get("name", ""),
        namespace=metadata.get("namespace", ""),
        description=spec.get("description"),
        labels=metadata.get("labels"),
        annotations=metadata.get("annotations"),
        spec=spec,
        status=status
    )


@router.get("", response_model=ToolListResponse)
@handle_k8s_errors(operation="list", resource_type="tool")
async def list_tools(request: Request, namespace: Optional[str] = Query(None, description=NAMESPACE_DESCRIPTION), pagination: PaginationParams = Depends(PaginationParams), impersonation: Optional[ImpersonationConfig] = Depends(get_impersonation_config)) -> ToolListResponse:
    """
    List a page of Tool CRs in a namespace.

    Args:
        namespace: The namespace to list tools from
        pagination: limit and continue token for server-side pagination

    Returns:
        ToolListResponse: One page of tools plus the continuation token
    """
    async with with_ark_client(namespace, VERSION, impersonation=impersonation) as ark_client:
        page = await ark_client.tools.a_list_page(
            limit=pagination.limit, continue_token=pagination.continue_token
        )

        tool_list = [tool_to_response(tool.to_dict()) for tool in page.items]

        return ToolListResponse(
            items=tool_list,
            count=len(tool_list),
            continue_token=page.continue_token,
            remaining_item_count=page.remaining_item_count,
        )


@router.post("", response_model=ToolDetailResponse, include_in_schema=False)
@handle_k8s_errors(operation="create", resource_type="tool")
async def create_tool(request: Request, body: ToolCreateRequest, namespace: Optional[str] = Query(None, description=NAMESPACE_DESCRIPTION), impersonation: Optional[ImpersonationConfig] = Depends(get_impersonation_config), secret_scope: SecretScope = Depends(get_secret_scope)) -> ToolDetailResponse:
    """
    Create a new Tool CR.
    
    Args:
        namespace: The namespace to create the tool in
        body: The tool creation request
        
    Returns:
        ToolDetailResponse: The created tool details
    """
    async with with_ark_client(namespace, VERSION, impersonation=impersonation) as ark_client:
        # Build the tool spec
        tool_spec = body.spec.model_dump(by_alias=True, exclude_none=True)
        
        # Create the ToolV1alpha1 object
        tool_resource = ToolV1alpha1(
            metadata={
                "name": body.name,
                "namespace": namespace,
                "labels": body.labels,
                "annotations": body.annotations
            },
            spec=ToolV1alpha1Spec(**tool_spec)
        )
        
        await enforce_personal_secret_refs(
            tool_resource.to_dict()["spec"], namespace=namespace, caller_scope=secret_scope
        )
        created_tool = await ark_client.tools.a_create(tool_resource)
        
        return tool_to_detail_response(created_tool.to_dict())


@router.get("/{tool_name}", response_model=ToolDetailResponse)
@handle_k8s_errors(operation="get", resource_type="tool")
async def get_tool(request: Request, tool_name: str, namespace: Optional[str] = Query(None, description=NAMESPACE_DESCRIPTION), impersonation: Optional[ImpersonationConfig] = Depends(get_impersonation_config)) -> ToolDetailResponse:
    """
    Get a specific Tool CR by name.
    
    Args:
        namespace: The namespace to get the tool from
        tool_name: The name of the tool
        
    Returns:
        ToolDetailResponse: The tool details
    """
    async with with_ark_client(namespace, VERSION, impersonation=impersonation) as ark_client:
        tool = await ark_client.tools.a_get(tool_name)
        
        return tool_to_detail_response(tool.to_dict())


@router.put("/{tool_name}", response_model=ToolDetailResponse, include_in_schema=False)
@handle_k8s_errors(operation="update", resource_type="tool")
async def update_tool(request: Request, tool_name: str, body: ToolUpdateRequest, namespace: Optional[str] = Query(None, description=NAMESPACE_DESCRIPTION), impersonation: Optional[ImpersonationConfig] = Depends(get_impersonation_config), secret_scope: SecretScope = Depends(get_secret_scope)) -> ToolDetailResponse:
    """
    Update a Tool CR by name.
    
    Args:
        namespace: The namespace containing the tool
        tool_name: The name of the tool
        body: The tool update request
        
    Returns:
        ToolDetailResponse: The updated tool details
    """
    async with with_ark_client(namespace, VERSION, impersonation=impersonation) as ark_client:
        # Get the existing tool first
        existing_tool = await ark_client.tools.a_get(tool_name)
        existing_dict = existing_tool.to_dict()
        
        # Update metadata if provided
        if body.labels is not None:
            existing_dict["metadata"]["labels"] = body.labels
        if body.annotations is not None:
            existing_dict["metadata"]["annotations"] = body.annotations
            
        # Update spec if provided
        if body.spec is not None:
            existing_dict["spec"] = body.spec.model_dump(by_alias=True, exclude_none=True)
        
        # Update the tool
        updated_resource = ToolV1alpha1(**existing_dict)
        
        await enforce_personal_secret_refs(
            updated_resource.to_dict()["spec"], namespace=namespace, caller_scope=secret_scope
        )
        updated_tool = await ark_client.tools.a_update(updated_resource)
        
        return tool_to_detail_response(updated_tool.to_dict())


@router.delete("/{tool_name}", status_code=204)
@handle_k8s_errors(operation="delete", resource_type="tool")
async def delete_tool(request: Request, tool_name: str, namespace: Optional[str] = Query(None, description=NAMESPACE_DESCRIPTION), impersonation: Optional[ImpersonationConfig] = Depends(get_impersonation_config)) -> None:
    """
    Delete a Tool CR by name.
    
    Args:
        namespace: The namespace containing the tool
        tool_name: The name of the tool
    """
    async with with_ark_client(namespace, VERSION, impersonation=impersonation) as ark_client:
        await ark_client.tools.a_delete(tool_name)
