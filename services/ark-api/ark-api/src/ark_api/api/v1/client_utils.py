"""Utilities for creating Kubernetes API clients with impersonation support."""
from kubernetes_asyncio.client import ApiClient

from ...core.k8s_clients import USER_AGENT, create_api_client, get_impersonating_api_client
from .dynamic_client import RaisingDynamicClient

__all__ = [
    "USER_AGENT",
    "create_api_client",
    "create_dynamic_client",
    "get_impersonating_api_client",
]


async def create_dynamic_client(api: ApiClient) -> RaisingDynamicClient:
    """Create a discovery-ready dynamic client that raises ApiException on error responses."""
    return await RaisingDynamicClient(api)
