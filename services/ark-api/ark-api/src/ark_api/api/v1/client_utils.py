"""Utilities for creating Kubernetes API clients with impersonation support."""
from typing import Optional
from kubernetes import client as sync_client
from kubernetes_asyncio.client import ApiClient
from ark_sdk.k8s import apply_impersonation_headers, create_sync_api_client
from ark_sdk.impersonation import ImpersonationConfig

from ...core.k8s_clients import USER_AGENT, create_api_client, get_impersonating_api_client
from .dynamic_client import RaisingDynamicClient

__all__ = [
    "USER_AGENT",
    "create_api_client",
    "create_dynamic_client",
    "get_impersonating_api_client",
    "get_impersonating_sync_api_client",
]


def get_impersonating_sync_api_client(
    impersonation: Optional[ImpersonationConfig] = None,
) -> sync_client.ApiClient:
    """Create a sync ApiClient with optional impersonation headers."""
    api = create_sync_api_client()
    api.user_agent = USER_AGENT
    return apply_impersonation_headers(api, impersonation)


async def create_dynamic_client(api: ApiClient) -> RaisingDynamicClient:
    """Create a discovery-ready dynamic client that raises ApiException on error responses."""
    return await RaisingDynamicClient(api)
