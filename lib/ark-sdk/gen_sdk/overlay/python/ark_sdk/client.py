from contextlib import asynccontextmanager
from typing import Optional

from ark_sdk import versions
from ark_sdk.k8s import get_context, release_api_client
from ark_sdk.impersonation import ImpersonationConfig
from ark_sdk.executor import (
    Parameter,
    Model,
    AgentConfig,
    MCPServerConfig,
    Message,
    ExecutionEngineRequest,
    ExecutionEngineResponse,
    BaseExecutor,
)
from ark_sdk.executor_app import ExecutorApp

V1_ALPHA1 = "v1alpha1"
V1_PREALPHA1 = "v1prealpha1"


def close_ark_client(ark_client) -> None:
    """Release every Kubernetes ApiClient owned by an ARK client's resource clients.

    A caller-owned ApiClient passed to get_client is left open for reuse.
    """
    for attribute in vars(ark_client).values():
        if getattr(attribute, "owns_api_client", True):
            release_api_client(getattr(attribute, "api_client", None))

_default_user_agent: Optional[str] = None

def set_default_user_agent(user_agent: str):
    """Set the default user-agent for all ARK clients created via with_ark_client/get_client."""
    global _default_user_agent
    _default_user_agent = user_agent

def _build_headers(impersonation: Optional[ImpersonationConfig] = None) -> Optional[dict]:
    if impersonation is None:
        return None
    if not impersonation.username or not impersonation.username.strip():
        raise ValueError("Impersonation requires a non-empty username")
    headers = {"Impersonate-User": impersonation.username}
    if impersonation.groups:
        # impersonation_patch turns this list into one Impersonate-Group header
        # per group at the transport layer.
        headers["Impersonate-Group"] = list(impersonation.groups)
    return headers

def get_client(namespace: Optional[str], version: str, impersonation: Optional[ImpersonationConfig] = None, user_agent: Optional[str] = None, api_client=None):
    if namespace is None:
        namespace = get_context()["namespace"]

    clazz = {
        V1_ALPHA1: versions.ARKClientV1alpha1,
        V1_PREALPHA1: versions.ARKClientV1prealpha1
    }.get(version)
    if not clazz:
        raise Exception(f"No client for {version}")
    if api_client is not None:
        return clazz(namespace, default_headers=_build_headers(impersonation), shared_api_client=api_client)
    return clazz(namespace, default_headers=_build_headers(impersonation), user_agent=user_agent or _default_user_agent)

@asynccontextmanager
async def with_ark_client(namespace: Optional[str], version: str, impersonation: Optional[ImpersonationConfig] = None, user_agent: Optional[str] = None, api_client=None):
    """
    Async context manager that provides an ARK client.

    Args:
        namespace: The Kubernetes namespace (defaults to current context)
        version: The API version to use
        impersonation: Optional impersonation config for K8s user identity
        user_agent: Optional user-agent override for the K8s API client
        api_client: Optional caller-owned sync ApiClient, already carrying its
            user-agent and the headers for ``impersonation``. It is shared by
            every resource client and left open on exit. ``impersonation`` still
            applies to the secrets client, which builds its own client.

    Yields:
        ARK client instance
    """
    ark_client = get_client(namespace, version, impersonation, user_agent=user_agent, api_client=api_client)
    try:
        yield ark_client
    finally:
        close_ark_client(ark_client)
