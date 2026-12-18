import asyncio
import logging
import uuid
from typing import Optional

from ark_sdk.client import V1_ALPHA1, with_ark_client
from ark_sdk.impersonation import ImpersonationConfig
from ark_sdk.models.query_v1alpha1 import QueryV1alpha1
from ark_sdk.models.query_v1alpha1_spec import QueryV1alpha1Spec
from ark_sdk.models.query_v1alpha1_spec_target import QueryV1alpha1SpecTarget

from ....constants.query_phases import QUERY_PHASE_CANCELED, QUERY_PHASE_DONE, QUERY_PHASE_ERROR
from ....utils.query_watch import query_error_message, watch_query

logger = logging.getLogger(__name__)


async def post_query(
    namespace: str, target_type: str, target: str, query: str, timeout: int = 60,
    impersonation: Optional[ImpersonationConfig] = None,
) -> str:
    """
    Post a query to ARK and return the query name.

    Args:
        namespace: Kubernetes namespace
        target_type: Type of target (agent, team, model, tool)
        target: Name of the target
        query: The input query text
        timeout: Timeout in seconds (default 60)

    Returns:
        The name of the created query
    """
    async with with_ark_client(namespace, V1_ALPHA1, impersonation=impersonation) as ark_client:
        query_spec = QueryV1alpha1Spec(
            input=query,
            target=QueryV1alpha1SpecTarget(name=target, type=target_type),
            timeout=f"{timeout}s",
        )

        # Create query object
        query_name = f"a2agw-query-{uuid.uuid4().hex[:8]}"
        query_obj = QueryV1alpha1(
            api_version="ark.mckinsey.com/v1alpha1",
            kind="Query",
            metadata={"name": query_name, "namespace": namespace},
            spec=query_spec,
        )

        # Create the query
        logger.info(f"Creating query {query_name} for {target_type}/{target}")
        await ark_client.queries.a_create(query_obj)

        return query_name


async def wait_for_query(namespace: str, query_name: str, impersonation: Optional[ImpersonationConfig] = None) -> str:
    """
    Wait for a query to reach a terminal phase and return its response.

    Follows the query with a Kubernetes watch instead of polling. The caller
    bounds the wait, so this function sets no deadline of its own.

    Args:
        namespace: Kubernetes namespace
        query_name: Name of the query to wait for

    Returns:
        The response content from the query
    """
    async for query in watch_query(query_name, namespace, impersonation):
        status = query.get("status") or {}
        phase = status.get("phase")
        logger.debug(f"Query {query_name} phase: {phase}")
        if phase == QUERY_PHASE_DONE:
            response = status.get("response")
            if response:
                return response.get("content") or "No response content"
            return "Query completed but no response available"
        if phase == QUERY_PHASE_ERROR:
            raise Exception(f"Query error: {query_error_message(status)}")
        if phase == QUERY_PHASE_CANCELED:
            raise Exception("Query canceled")
    raise Exception(f"Query {query_name} stopped without reaching a terminal phase")


async def cancel_query(namespace: str, query_name: str, impersonation: Optional[ImpersonationConfig] = None) -> None:
    """Ask the controller to stop a query by setting spec.cancel."""
    async with with_ark_client(namespace, V1_ALPHA1, impersonation=impersonation) as ark_client:
        await ark_client.queries.a_patch(query_name, {"spec": {"cancel": True}})


async def post_query_and_wait(
    namespace: str, target_type: str, target: str, query: str, timeout: int = 60,
    impersonation: Optional[ImpersonationConfig] = None,
) -> str:
    """
    Post a query to ARK and wait for the result.

    Args:
        namespace: Kubernetes namespace
        target_type: Type of target (agent, team, model, tool)
        target: Name of the target
        query: The input query text
        timeout: Timeout in seconds (default 60)

    Returns:
        The response content from the query
    """
    query_name = await post_query(namespace, target_type, target, query, timeout, impersonation=impersonation)
    try:
        return await wait_for_query(namespace, query_name, impersonation=impersonation)
    except asyncio.CancelledError:
        logger.info(f"Canceling query {query_name} after its A2A task was canceled or timed out")
        try:
            await asyncio.shield(cancel_query(namespace, query_name, impersonation=impersonation))
        except Exception as e:
            logger.warning(f"Could not cancel query {query_name}: {e}")
        raise
