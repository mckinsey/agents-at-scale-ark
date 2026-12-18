"""Watch a Query until it reaches a terminal phase."""

import logging
from typing import AsyncIterator, Optional
from kubernetes_asyncio import client, watch
from kubernetes_asyncio.client.rest import ApiException
from ark_sdk.impersonation import ImpersonationConfig

from ark_api.api.v1.client_utils import get_impersonating_api_client
from ark_api.constants.query_phases import TERMINAL_QUERY_PHASES
from ark_api.core.constants import GROUP

logger = logging.getLogger(__name__)

VERSION = "v1alpha1"
QUERY_WATCH_TIMEOUT_SECONDS = 300


class QueryDeletedError(Exception):
    """The Query was deleted while it was being watched."""


def is_terminal(query: dict) -> bool:
    return (query.get("status") or {}).get("phase") in TERMINAL_QUERY_PHASES


def query_error_message(status: dict) -> str:
    """Pick the most specific error text from a Query status."""
    content = (status.get("response") or {}).get("content")
    if content:
        return content
    if status.get("message"):
        return status["message"]
    for condition in reversed(status.get("conditions") or []):
        if condition.get("message"):
            return condition["message"]
    return "Query execution failed: No error details available"


def _get_error_detail(status: dict) -> dict:
    """Extract error details from query status.

    Returns a structured error dict with:
    - message: The error message from the response or status
    """
    # The response dict carries model output content; keep it verbose-only (see logging contract).
    logger.info(f"_get_error_detail - error_message: {status.get('message', '')}")
    logger.debug(f"_get_error_detail - response: {status.get('response', {})}")

    return {
        "message": query_error_message(status),
        "errors": []
    }


async def watch_query(
    query_name: str,
    namespace: str,
    impersonation: Optional[ImpersonationConfig],
) -> AsyncIterator[dict]:
    """Yield the Query as read, then on every change, and stop after a terminal phase.

    Reads the Query first and watches from its resourceVersion, so a phase
    change between the read and the watch is never missed. When the watch
    expires (410) or closes, the Query is read again and watched anew, so the
    same state can be yielded more than once. Raises ApiException when the
    Query cannot be read and QueryDeletedError when it is deleted.
    """
    async with get_impersonating_api_client(impersonation) as api:
        custom_api = client.CustomObjectsApi(api)
        while True:
            query = await custom_api.get_namespaced_custom_object(
                GROUP, VERSION, namespace, "queries", query_name
            )
            yield query
            if is_terminal(query):
                return
            try:
                async with watch.Watch() as query_watch:
                    async for event in query_watch.stream(
                        custom_api.list_namespaced_custom_object,
                        group=GROUP,
                        version=VERSION,
                        namespace=namespace,
                        plural="queries",
                        field_selector=f"metadata.name={query_name}",
                        resource_version=query["metadata"]["resourceVersion"],
                        timeout_seconds=QUERY_WATCH_TIMEOUT_SECONDS,
                    ):
                        if event["type"] == "DELETED":
                            raise QueryDeletedError(query_name)
                        if event["type"] in ("ADDED", "MODIFIED"):
                            yield event["raw_object"]
                            if is_terminal(event["raw_object"]):
                                return
            except ApiException as e:
                if e.status != 410:
                    raise
