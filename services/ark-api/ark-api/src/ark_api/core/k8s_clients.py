"""Kubernetes API clients reused across requests, one set per impersonated identity.

Every client keeps its connections to kube-apiserver open between requests, so
a request no longer pays for a new TCP connection and TLS handshake. Clients are
keyed on the impersonated identity (username and groups) and carry that identity
as default headers set once at creation, so two identities never share a client.
A client is closed only once no request holds it.
"""
import asyncio
import logging
import os
import time
from collections import OrderedDict
from contextlib import asynccontextmanager
from typing import Any, AsyncIterator, Optional

from kubernetes import client as sync_client
from kubernetes_asyncio.client import ApiClient
from ark_sdk.client import with_ark_client as sdk_with_ark_client
from ark_sdk.impersonation import ImpersonationConfig
from ark_sdk.k8s import (
    apply_impersonation_headers,
    create_api_client as sdk_create_api_client,
    create_sync_api_client,
    release_api_client,
)

logger = logging.getLogger(__name__)

USER_AGENT = "ArkAPI"
DEFAULT_MAX_IDENTITIES = 256
DEFAULT_IDLE_SECONDS = 300


def _positive_int_env(name: str, default: int) -> int:
    value = os.getenv(name, str(default))
    try:
        parsed = int(value)
    except ValueError:
        raise ValueError(f"{name} must be a whole number, got {value!r}") from None
    if parsed <= 0:
        raise ValueError(f"{name} must be greater than 0, got {parsed}")
    return parsed


class _Entry:
    def __init__(self, impersonation: Optional[ImpersonationConfig], loop: asyncio.AbstractEventLoop):
        self.impersonation = impersonation
        self.loop = loop
        self.sync_client: Optional[sync_client.ApiClient] = None
        self.async_client: Optional[ApiClient] = None
        self.leases = 0
        self.last_used = time.monotonic()
        self.retired = False


class KubernetesClientPool:
    """Bounded pool of sync and async Kubernetes ApiClients keyed on identity.

    All bookkeeping runs on the event loop without awaiting, so concurrent
    requests for the same identity always get the same entry.
    """

    def __init__(self, max_identities: int, idle_seconds: int):
        self.max_identities = max_identities
        self.idle_seconds = idle_seconds
        self._entries: "OrderedDict[Any, _Entry]" = OrderedDict()
        self._closing: set = set()

    @staticmethod
    def _key(impersonation: Optional[ImpersonationConfig]):
        return impersonation.cache_key if impersonation else None

    def _acquire(self, impersonation: Optional[ImpersonationConfig]) -> _Entry:
        loop = asyncio.get_running_loop()
        key = self._key(impersonation)
        self._expire_idle()

        entry = self._entries.get(key)
        if entry is not None and entry.loop is not loop:
            self._retire(self._entries.pop(key))
            entry = None
        if entry is None:
            self._make_room()
            entry = _Entry(impersonation, loop)
            self._entries[key] = entry

        self._entries.move_to_end(key)
        entry.leases += 1
        entry.last_used = time.monotonic()
        return entry

    def _release(self, entry: _Entry) -> None:
        entry.leases -= 1
        entry.last_used = time.monotonic()
        if entry.retired and entry.leases == 0:
            self._close(entry)

    def _expire_idle(self) -> None:
        cutoff = time.monotonic() - self.idle_seconds
        for key, entry in list(self._entries.items()):
            if entry.leases == 0 and entry.last_used < cutoff:
                self._retire(self._entries.pop(key))

    def _make_room(self) -> None:
        while len(self._entries) >= self.max_identities:
            idle = next((k for k, e in self._entries.items() if e.leases == 0), None)
            key = idle if idle is not None else next(iter(self._entries))
            self._retire(self._entries.pop(key))

    def _retire(self, entry: _Entry) -> None:
        entry.retired = True
        if entry.leases == 0:
            self._close(entry)

    def _close(self, entry: _Entry) -> None:
        if entry.sync_client is not None:
            release_api_client(entry.sync_client)
            entry.sync_client = None
        if entry.async_client is not None:
            session = entry.async_client
            entry.async_client = None
            try:
                running = asyncio.get_running_loop()
            except RuntimeError:
                running = None
            if running is not entry.loop:
                logger.debug("Dropping Kubernetes client created on another event loop")
                return
            task = running.create_task(session.close())
            self._closing.add(task)
            task.add_done_callback(self._closing.discard)

    def _sync_client(self, entry: _Entry) -> sync_client.ApiClient:
        if entry.sync_client is None:
            api = create_sync_api_client()
            api.user_agent = USER_AGENT
            entry.sync_client = apply_impersonation_headers(api, entry.impersonation)
        return entry.sync_client

    def _async_client(self, entry: _Entry) -> ApiClient:
        if entry.async_client is None:
            api = sdk_create_api_client()
            api.user_agent = USER_AGENT
            entry.async_client = apply_impersonation_headers(api, entry.impersonation)
        return entry.async_client

    @asynccontextmanager
    async def sync_api_client(self, impersonation: Optional[ImpersonationConfig] = None) -> AsyncIterator[sync_client.ApiClient]:
        entry = self._acquire(impersonation)
        try:
            yield self._sync_client(entry)
        finally:
            self._release(entry)

    @asynccontextmanager
    async def async_api_client(self, impersonation: Optional[ImpersonationConfig] = None) -> AsyncIterator[ApiClient]:
        entry = self._acquire(impersonation)
        try:
            yield self._async_client(entry)
        finally:
            self._release(entry)

    async def close(self) -> None:
        for entry in self._entries.values():
            self._retire(entry)
        self._entries.clear()
        if self._closing:
            await asyncio.gather(*self._closing, return_exceptions=True)


_pool: Optional[KubernetesClientPool] = None


def get_client_pool() -> KubernetesClientPool:
    global _pool
    if _pool is None:
        _pool = KubernetesClientPool(
            max_identities=_positive_int_env("ARK_API_K8S_CLIENT_MAX_IDENTITIES", DEFAULT_MAX_IDENTITIES),
            idle_seconds=_positive_int_env("ARK_API_K8S_CLIENT_IDLE_SECONDS", DEFAULT_IDLE_SECONDS),
        )
    return _pool


async def close_client_pool() -> None:
    global _pool
    if _pool is not None:
        await _pool.close()
        _pool = None


@asynccontextmanager
async def create_api_client() -> AsyncIterator[ApiClient]:
    """Async ApiClient for the ark-api service account."""
    async with get_client_pool().async_api_client(None) as api:
        yield api


@asynccontextmanager
async def get_impersonating_api_client(impersonation: Optional[ImpersonationConfig] = None) -> AsyncIterator[ApiClient]:
    """Async ApiClient for the impersonated identity, or the service account when None.

    The ``Impersonate-Group`` list becomes one header per group through the
    rest-client patch in ``ark_sdk.impersonation_patch``.
    """
    async with get_client_pool().async_api_client(impersonation) as api:
        yield api


@asynccontextmanager
async def with_ark_client(namespace: Optional[str], version: str, impersonation: Optional[ImpersonationConfig] = None):
    """ARK client whose resource clients share the pooled sync ApiClient for the identity."""
    async with get_client_pool().sync_api_client(impersonation) as api:
        async with sdk_with_ark_client(namespace, version, impersonation, api_client=api) as ark_client:
            yield ark_client
