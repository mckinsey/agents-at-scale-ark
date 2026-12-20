"""Kubernetes memories API endpoints."""
import logging
from typing import Optional

from fastapi import APIRouter, Depends, Query, Request
from ark_sdk.models.memory_v1alpha1 import MemoryV1alpha1
from ark_sdk.models.memory_v1alpha1_spec import MemoryV1alpha1Spec
from ark_sdk.impersonation import ImpersonationConfig
from ark_sdk.secret_scope import SecretScope

from ...core.k8s_clients import with_ark_client

from ...auth.dependencies import get_impersonation_config
from ...auth.secret_scope import get_secret_scope
from ...services.personal_secret_refs import enforce_personal_secret_refs

from ...models.memories import (
    MemoryResponse,
    MemoryListResponse,
    MemoryCreateRequest,
    MemoryUpdateRequest,
    MemoryDetailResponse,
    MemorySpecResponse,
)
from ...models.conversations import MemoryMessageResponse, MemoryMessageListResponse
from ...utils.memory_client import (
    get_memory_service_address,
    fetch_memory_service_data,
    get_all_memory_resources
)
from .exceptions import handle_k8s_errors
from ...constants.query_param_descriptions import NAMESPACE_DESCRIPTION
from .pagination import PaginationParams

logger = logging.getLogger(__name__)

router = APIRouter(
    prefix="/memories", tags=["memories"])

# CRD configuration
VERSION = "v1alpha1"


def memory_to_response(memory) -> MemoryResponse:
    """Convert a Kubernetes Memory CR to a response model."""
    # Handle both dict and SDK model objects
    if hasattr(memory, 'to_dict'):
        memory_dict = memory.to_dict()
    else:
        memory_dict = memory
    
    metadata = memory_dict.get("metadata", {})
    status = memory_dict.get("status", {})
    
    return MemoryResponse(
        name=metadata.get("name", ""),
        namespace=metadata.get("namespace", ""),
        labels=metadata.get("labels"),
        status=status.get("phase")
    )


def memory_to_detail_response(memory) -> MemoryDetailResponse:
    """Convert a Kubernetes Memory CR to a detailed response model."""
    # Handle both dict and SDK model objects
    if hasattr(memory, 'to_dict'):
        memory_dict = memory.to_dict()
    else:
        memory_dict = memory
    
    metadata = memory_dict.get("metadata", {})
    spec = memory_dict.get("spec", {})
    status = memory_dict.get("status", {})
    
    return MemoryDetailResponse(
        name=metadata.get("name", ""),
        namespace=metadata.get("namespace", ""),
        labels=metadata.get("labels"),
        annotations=metadata.get("annotations"),
        spec=MemorySpecResponse(**spec) if spec else None,
        status=status
    )


@router.get("", response_model=MemoryListResponse)
@handle_k8s_errors(operation="list", resource_type="memory")
async def list_memories(request: Request, namespace: Optional[str] = Query(None, description=NAMESPACE_DESCRIPTION), pagination: PaginationParams = Depends(PaginationParams), impersonation: Optional[ImpersonationConfig] = Depends(get_impersonation_config)) -> MemoryListResponse:
    """List a page of memories in a namespace."""
    async with with_ark_client(namespace, VERSION, impersonation=impersonation) as client:
        page = await client.memories.a_list_page(
            limit=pagination.limit, continue_token=pagination.continue_token
        )

        memory_responses = [memory_to_response(memory.to_dict()) for memory in page.items]
        return MemoryListResponse(
            items=memory_responses,
            count=len(memory_responses),
            continue_token=page.continue_token,
            remaining_item_count=page.remaining_item_count,
        )


@router.get("/{name}", response_model=MemoryDetailResponse)
@handle_k8s_errors(operation="get", resource_type="memory")
async def get_memory(request: Request, name: str, namespace: Optional[str] = Query(None, description=NAMESPACE_DESCRIPTION), impersonation: Optional[ImpersonationConfig] = Depends(get_impersonation_config)) -> MemoryDetailResponse:
    """Get a specific memory by name."""
    async with with_ark_client(namespace, VERSION, impersonation=impersonation) as client:
        memory = await client.memories.a_get(name)
        return memory_to_detail_response(memory.to_dict())


@router.post("", response_model=MemoryDetailResponse)
@handle_k8s_errors(operation="create", resource_type="memory")
async def create_memory(request: Request, memory_request: MemoryCreateRequest, namespace: Optional[str] = Query(None, description=NAMESPACE_DESCRIPTION), impersonation: Optional[ImpersonationConfig] = Depends(get_impersonation_config), secret_scope: SecretScope = Depends(get_secret_scope)) -> MemoryDetailResponse:
    """Create a new memory."""
    async with with_ark_client(namespace, VERSION, impersonation=impersonation) as client:
        memory_obj = MemoryV1alpha1(
            metadata={
                "name": memory_request.name,
                "namespace": namespace,
                "labels": memory_request.labels,
                "annotations": memory_request.annotations,
            },
            spec=MemoryV1alpha1Spec(**memory_request.spec.model_dump(exclude_none=True))
        )

        await enforce_personal_secret_refs(
            memory_obj.to_dict()["spec"], namespace=namespace, caller_scope=secret_scope
        )
        created_memory = await client.memories.a_create(memory_obj)
        return memory_to_detail_response(created_memory.to_dict())


@router.put("/{name}", response_model=MemoryDetailResponse)
@handle_k8s_errors(operation="update", resource_type="memory")
async def update_memory(request: Request, name: str, memory_request: MemoryUpdateRequest, namespace: Optional[str] = Query(None, description=NAMESPACE_DESCRIPTION), impersonation: Optional[ImpersonationConfig] = Depends(get_impersonation_config), secret_scope: SecretScope = Depends(get_secret_scope)) -> MemoryDetailResponse:
    """Update an existing memory."""
    async with with_ark_client(namespace, VERSION, impersonation=impersonation) as client:
        existing_memory = await client.memories.a_get(name)
        existing_dict = existing_memory.to_dict()

        if memory_request.labels is not None:
            existing_dict["metadata"]["labels"] = memory_request.labels
        if memory_request.annotations is not None:
            existing_dict["metadata"]["annotations"] = memory_request.annotations
        if memory_request.spec is not None:
            existing_dict["spec"] = memory_request.spec.model_dump(exclude_none=True)

        memory_obj = MemoryV1alpha1(**existing_dict)

        await enforce_personal_secret_refs(
            memory_obj.to_dict()["spec"], namespace=namespace, caller_scope=secret_scope
        )
        updated_memory = await client.memories.a_update(memory_obj)
        return memory_to_detail_response(updated_memory.to_dict())


@router.delete("/{name}")
@handle_k8s_errors(operation="delete", resource_type="memory")
async def delete_memory(request: Request, name: str, namespace: Optional[str] = Query(None, description=NAMESPACE_DESCRIPTION), impersonation: Optional[ImpersonationConfig] = Depends(get_impersonation_config)) -> dict:
    """Delete a memory."""
    async with with_ark_client(namespace, VERSION, impersonation=impersonation) as client:
        await client.memories.a_delete(name)
        return {"message": f"Memory {name} deleted successfully"}


@router.get("/{name}/conversations/{conversation_id}/messages")
@handle_k8s_errors(operation="get", resource_type="memory")
async def get_memory_messages(request: Request, name: str, conversation_id: str, namespace: Optional[str] = Query(None, description=NAMESPACE_DESCRIPTION), impersonation: Optional[ImpersonationConfig] = Depends(get_impersonation_config)) -> dict:
    """Get messages for a specific conversation from a memory resource."""
    async with with_ark_client(namespace, VERSION, impersonation=impersonation) as client:
        memory = await client.memories.a_get(name)
        memory_dict = memory.to_dict()

        service_url = get_memory_service_address(memory_dict)

        return await fetch_memory_service_data(
            service_url,
            "/messages",
            params={"conversation_id": conversation_id},
            memory_name=name
        )


# Add this as a separate router to avoid conflicts with existing prefix
memory_messages_router = APIRouter(prefix="/memory-messages", tags=["memory-messages"])


@memory_messages_router.get("", response_model=MemoryMessageListResponse)
@handle_k8s_errors(operation="list", resource_type="memory-messages")
async def list_memory_messages(
    request: Request,
    namespace: Optional[str] = Query(None, description=NAMESPACE_DESCRIPTION),
    memory: Optional[str] = Query(None, description="Filter by memory name"),
    conversation: Optional[str] = Query(None, description="Filter by conversation ID"),
    query: Optional[str] = Query(None, description="Filter by query ID"),
    impersonation: Optional[ImpersonationConfig] = Depends(get_impersonation_config),
) -> MemoryMessageListResponse:
    """List all memory messages with context, optionally filtered."""
    async with with_ark_client(namespace, VERSION, impersonation=impersonation) as client:
        memory_dicts = await get_all_memory_resources(client, memory)
        
        all_messages = []
        
        for memory_dict in memory_dicts:
            memory_name = memory_dict.get("metadata", {}).get("name", "")
            
            try:
                service_url = get_memory_service_address(memory_dict)
                
                # Build query parameters
                params = {}
                if conversation:
                    params["conversation_id"] = conversation
                if query:
                    params["query_id"] = query
                
                data = await fetch_memory_service_data(
                    service_url,
                    "/messages",
                    params=params,
                    memory_name=memory_name
                )
                
                messages = data.get("items", [])
                
                # Convert each database record to response format
                for msg_record in messages:
                    all_messages.append(MemoryMessageResponse(
                        timestamp=msg_record.get("timestamp"),
                        memoryName=memory_name,
                        conversationId=msg_record.get("conversation_id"),
                        queryId=msg_record.get("query_id"),
                        message=msg_record.get("message"),
                        sequence=msg_record.get("sequence")
                    ))
            
            except Exception as e:
                logger.error(f"Failed to get messages from memory {memory_name}: {e}")
                # Continue processing other memories
                continue
        
        # Sort by sequence number descending (newest first) to maintain proper chronological order
        # This ensures messages appear in the correct order regardless of timestamp precision
        all_messages.sort(key=lambda x: x.sequence or 0, reverse=True)
        
        return MemoryMessageListResponse(
            items=all_messages,
            total=len(all_messages)
        )