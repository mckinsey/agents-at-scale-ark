"""Kubernetes agents API endpoints."""
import logging
import json

from enum import Enum

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import ValidationError
from typing import Optional
from ark_sdk.models.agent_v1alpha1 import AgentV1alpha1
from ark_sdk.impersonation import ImpersonationConfig
from ark_sdk.secret_scope import SecretScope

from ...core.k8s_clients import with_ark_client

from ...auth.dependencies import get_impersonation_config
from ...auth.secret_scope import get_secret_scope
from ...services.personal_secret_refs import enforce_personal_secret_refs

from ...models.agents import (
    AgentResponse,
    AgentListResponse,
    AgentCreateRequest,
    AgentUpdateRequest,
    AgentDetailResponse,
    Skill,
)
from ...models.common import extract_availability_from_conditions
from ...constants.annotations import (
    A2A_SERVER_ADDRESS_ANNOTATION,
    A2A_SERVER_NAME_ANNOTATION,
    A2A_SERVER_SKILLS_ANNOTATION,
    ORIGIN_ANNOTATION,
    OUTPUT_SCHEMA_ANNOTATION,
)
from ...utils.output_schema import validate_output_schema
from .exceptions import handle_k8s_errors
from .pagination import PaginationParams
from ...constants.query_param_descriptions import NAMESPACE_DESCRIPTION, VIEW_DESCRIPTION

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/agents", tags=["agents"])


UPDATABLE_ANNOTATIONS = frozenset({OUTPUT_SCHEMA_ANNOTATION})


class AgentView(str, Enum):
    """Detail level for agent list responses."""
    FULL = "full"
    SUMMARY = "summary"
    WITH_TOOLS = "with-tools"

# CRD configuration
VERSION = "v1alpha1"

def agent_to_response(agent: dict, view: AgentView = AgentView.FULL) -> AgentResponse:
    """Convert a Kubernetes Agent CR to a response model.

    Trimmed views omit the heavy fields the list UI never renders: prompt is
    dropped and annotations are reduced to the origin and A2A server name keys. The with-tools view
    is a trimmed view that additionally carries the referenced tool names so a
    list caller can compute tool usage without a per-agent detail fetch.
    """
    metadata = agent.get("metadata", {})
    spec = agent.get("spec", {})
    status = agent.get("status", {})

    # Extract model ref name if exists
    model_ref = None
    if spec.get("modelRef"):
        model_ref = spec["modelRef"].get("name")

    # Extract availability from conditions
    conditions = status.get("conditions", [])
    availability = extract_availability_from_conditions(conditions, "Available")

    annotations = metadata.get("annotations", {})
    prompt = spec.get("prompt")
    trimmed = view in (AgentView.SUMMARY, AgentView.WITH_TOOLS)
    if trimmed:
        prompt = None
        annotations = {
            key: value
            for key, value in annotations.items()
            if key in (ORIGIN_ANNOTATION, A2A_SERVER_NAME_ANNOTATION)
        }

    tool_names = None
    if view is AgentView.WITH_TOOLS:
        tool_names = [
            tool["name"]
            for tool in spec.get("tools", [])
            if isinstance(tool, dict) and tool.get("name")
        ]

    return AgentResponse(
        name=metadata.get("name", ""),
        namespace=metadata.get("namespace", ""),
        description=spec.get("description"),
        model_ref=model_ref,
        prompt=prompt,
        available=availability,
        annotations=annotations,
        tool_names=tool_names
    )

def agent_to_detail_response(agent: dict) -> AgentDetailResponse:
    """Convert a Kubernetes Agent CR to a detailed response model."""
    metadata = agent.get("metadata", {})
    spec = agent.get("spec", {})
    status = agent.get("status", {})
    annotations = metadata.get("annotations", {})
    
    is_a2a = A2A_SERVER_ADDRESS_ANNOTATION in annotations
    
    skills = []
    if A2A_SERVER_SKILLS_ANNOTATION in annotations:
        try:
            skills_data = json.loads(annotations[A2A_SERVER_SKILLS_ANNOTATION])
        except (json.JSONDecodeError, TypeError):
            logger.warning(f"Failed to parse skills annotation for agent {metadata.get('name', '')}")
            skills_data = []
        for item in skills_data if isinstance(skills_data, list) else []:
            try:
                skills.append(Skill.model_validate(item))
            except ValidationError:
                logger.warning(f"Skipping invalid skill entry for agent {metadata.get('name', '')}")
    
    # Extract availability from conditions
    conditions = status.get("conditions", [])
    availability = extract_availability_from_conditions(conditions, "Available")

    return AgentDetailResponse(
        name=metadata.get("name", ""),
        namespace=metadata.get("namespace", ""),
        description=spec.get("description"),
        executionEngine=spec.get("executionEngine"),
        modelRef=spec.get("modelRef"),
        parameters=spec.get("parameters"),
        prompt=spec.get("prompt"),
        tools=spec.get("tools"),
        overrides=spec.get("overrides"),
        skills=skills,
        isA2A=is_a2a,
        available=availability,
        status=status,
        annotations=annotations
    )


@router.get("", response_model=AgentListResponse)
@handle_k8s_errors(operation="list", resource_type="agent")
async def list_agents(request: Request, namespace: Optional[str] = Query(None, description=NAMESPACE_DESCRIPTION), view: AgentView = Query(AgentView.FULL, description=VIEW_DESCRIPTION), pagination: PaginationParams = Depends(PaginationParams), impersonation: Optional[ImpersonationConfig] = Depends(get_impersonation_config)) -> AgentListResponse:
    """
    List a page of Agent CRs in a namespace.

    Args:
        namespace: The namespace to list agents from (defaults to current context)
        view: response detail level; 'summary' omits heavy fields for list rendering
        pagination: limit and continue token for server-side pagination

    Returns:
        AgentListResponse: One page of agents plus the continuation token
    """
    async with with_ark_client(namespace, VERSION, impersonation=impersonation) as ark_client:
        page = await ark_client.agents.a_list_page(
            limit=pagination.limit, continue_token=pagination.continue_token
        )

        agent_list = [agent_to_response(agent.to_dict(), view) for agent in page.items]

        return AgentListResponse(
            items=agent_list,
            count=len(agent_list),
            continue_token=page.continue_token,
            remaining_item_count=page.remaining_item_count,
        )


@router.post("", response_model=AgentDetailResponse)
@handle_k8s_errors(operation="create", resource_type="agent")
async def create_agent(request: Request, body: AgentCreateRequest, namespace: Optional[str] = Query(None, description=NAMESPACE_DESCRIPTION), impersonation: Optional[ImpersonationConfig] = Depends(get_impersonation_config), secret_scope: SecretScope = Depends(get_secret_scope)) -> AgentDetailResponse:
    """
    Create a new Agent CR.
    
    Args:
        namespace: The namespace to create the agent in
        body: The agent creation request
        
    Returns:
        AgentDetailResponse: The created agent details
    """
    async with with_ark_client(namespace, VERSION, impersonation=impersonation) as ark_client:
        # Build the agent spec
        agent_spec = {}
        
        # Add optional fields if provided
        if body.description is not None:
            agent_spec["description"] = body.description
        
        if body.executionEngine is not None:
            agent_spec["executionEngine"] = body.executionEngine.model_dump(exclude_none=True)
        
        if body.modelRef is not None:
            agent_spec["modelRef"] = body.modelRef.model_dump(exclude_none=True)
        
        if body.parameters is not None:
            agent_spec["parameters"] = [param.model_dump(exclude_none=True) for param in body.parameters]
        
        if body.prompt is not None:
            agent_spec["prompt"] = body.prompt
        
        if body.tools is not None:
            agent_spec["tools"] = [tool.model_dump(exclude_none=True) for tool in body.tools]

        if body.overrides is not None:
            agent_spec["overrides"] = [override.model_dump(exclude_none=True) for override in body.overrides]

        # Create the agent object
        agent = AgentV1alpha1(
            metadata={"name": body.name, "namespace": namespace},
            spec=agent_spec
        )
        
        await enforce_personal_secret_refs(
            agent.to_dict()["spec"], namespace=namespace, caller_scope=secret_scope
        )
        created_agent = await ark_client.agents.a_create(agent)
        
        return agent_to_detail_response(created_agent.to_dict())


@router.get("/{agent_name}", response_model=AgentDetailResponse)
@handle_k8s_errors(operation="get", resource_type="agent")
async def get_agent(request: Request, agent_name: str, namespace: Optional[str] = Query(None, description=NAMESPACE_DESCRIPTION), impersonation: Optional[ImpersonationConfig] = Depends(get_impersonation_config)) -> AgentDetailResponse:
    """
    Get a specific Agent CR by name.
    
    Args:
        namespace: The namespace to get the agent from
        agent_name: The name of the agent
        
    Returns:
        AgentDetailResponse: The agent details
    """
    async with with_ark_client(namespace, VERSION, impersonation=impersonation) as ark_client:
        agent = await ark_client.agents.a_get(agent_name)
        
        return agent_to_detail_response(agent.to_dict())


@router.put("/{agent_name}", response_model=AgentDetailResponse)
@handle_k8s_errors(operation="update", resource_type="agent")
async def update_agent(request: Request, agent_name: str, body: AgentUpdateRequest, namespace: Optional[str] = Query(None, description=NAMESPACE_DESCRIPTION), impersonation: Optional[ImpersonationConfig] = Depends(get_impersonation_config), secret_scope: SecretScope = Depends(get_secret_scope)) -> AgentDetailResponse:
    """
    Update an Agent CR by name.
    
    Args:
        namespace: The namespace containing the agent
        agent_name: The name of the agent
        body: The agent update request
        
    Returns:
        AgentDetailResponse: The updated agent details
    """
    updates = body.model_dump(exclude_unset=True)
    annotation_updates = updates.pop("annotations", None) or {}
    _validate_annotation_updates(annotation_updates)

    async with with_ark_client(namespace, VERSION, impersonation=impersonation) as ark_client:
        existing_agent = await ark_client.agents.a_get(agent_name)
        existing_agent_dict = existing_agent.to_dict()
        _ensure_agent_editable(agent_name, existing_agent_dict)

        _apply_spec_updates(existing_agent_dict["spec"], updates)
        _apply_annotation_updates(existing_agent_dict, annotation_updates)

        updated_agent_obj = AgentV1alpha1(**existing_agent_dict)
        await enforce_personal_secret_refs(
            updated_agent_obj.to_dict()["spec"], namespace=namespace, caller_scope=secret_scope
        )
        updated_agent = await ark_client.agents.a_update(updated_agent_obj)

        return agent_to_detail_response(updated_agent.to_dict())


def _validate_annotation_updates(annotation_updates: dict) -> None:
    disallowed_annotations = sorted(set(annotation_updates) - UPDATABLE_ANNOTATIONS)
    if disallowed_annotations:
        raise HTTPException(
            status_code=400,
            detail=f"Annotations not allowed: {', '.join(disallowed_annotations)}",
        )
    output_schema = annotation_updates.get(OUTPUT_SCHEMA_ANNOTATION)
    if output_schema is None:
        return
    schema_error = validate_output_schema(output_schema)
    if schema_error:
        raise HTTPException(
            status_code=400,
            detail=f"Invalid output schema: {schema_error}",
        )


def _ensure_agent_editable(agent_name: str, agent_dict: dict) -> None:
    existing_annotations = agent_dict.get("metadata", {}).get("annotations") or {}
    if A2A_SERVER_NAME_ANNOTATION in existing_annotations:
        raise HTTPException(
            status_code=409,
            detail=(
                f"Agent {agent_name} is managed by A2A server "
                f"{existing_annotations[A2A_SERVER_NAME_ANNOTATION]} and can't be edited. "
                "To change it, update the A2A server."
            ),
        )


def _apply_spec_updates(spec: dict, updates: dict) -> None:
    # exclude_unset keeps only the fields the client actually sent, so an
    # omitted field is left as-is while one explicitly set to null is
    # cleared. Conflating those two was the original bug.
    for field, value in updates.items():
        if value is None:
            spec.pop(field, None)
        else:
            spec[field] = value


def _apply_annotation_updates(agent_dict: dict, annotation_updates: dict) -> None:
    if not annotation_updates:
        return
    metadata = agent_dict.setdefault("metadata", {})
    annotations = dict(metadata.get("annotations") or {})
    for key, value in annotation_updates.items():
        if value is None:
            annotations.pop(key, None)
        else:
            annotations[key] = value
    metadata["annotations"] = annotations


@router.delete("/{agent_name}", status_code=204)
@handle_k8s_errors(operation="delete", resource_type="agent")
async def delete_agent(request: Request, agent_name: str, namespace: Optional[str] = Query(None, description=NAMESPACE_DESCRIPTION), impersonation: Optional[ImpersonationConfig] = Depends(get_impersonation_config)) -> None:
    """
    Delete an Agent CR by name.
    
    Args:
        namespace: The namespace containing the agent
        agent_name: The name of the agent
    """
    async with with_ark_client(namespace, VERSION, impersonation=impersonation) as ark_client:
        await ark_client.agents.a_delete(agent_name)
