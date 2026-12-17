"""Tests for the pooled Kubernetes API clients."""
import asyncio
import os
import unittest
from unittest.mock import AsyncMock, MagicMock, call, patch

from ark_sdk.impersonation import ImpersonationConfig

from ark_api.core import k8s_clients
from ark_api.core.k8s_clients import KubernetesClientPool, get_client_pool

MODULE = "ark_api.core.k8s_clients"

JANE = ImpersonationConfig(username="jane@acme.com", groups=["team-a", "team-b"])
JANE_REORDERED = ImpersonationConfig(username="jane@acme.com", groups=["team-b", "team-a"])
BOB = ImpersonationConfig(username="bob@acme.com", groups=["team-a"])


def _async_api_client():
    api = MagicMock()
    api.close = AsyncMock()
    return api


class PoolTestCase(unittest.IsolatedAsyncioTestCase):

    def setUp(self):
        self.async_factory = patch(f"{MODULE}.sdk_create_api_client", side_effect=lambda: _async_api_client())
        self.sync_factory = patch(f"{MODULE}.create_sync_api_client", side_effect=lambda: MagicMock())
        self.release = patch(f"{MODULE}.release_api_client")
        self.mock_async_factory = self.async_factory.start()
        self.mock_sync_factory = self.sync_factory.start()
        self.mock_release = self.release.start()
        self.addCleanup(patch.stopall)

    async def _async_client(self, pool, impersonation=None):
        async with pool.async_api_client(impersonation) as api:
            return api

    async def _sync_client(self, pool, impersonation=None):
        async with pool.sync_api_client(impersonation) as api:
            return api


class TestIdentityKeying(PoolTestCase):

    async def test_reuses_the_client_for_the_same_identity(self):
        pool = KubernetesClientPool(max_identities=10, idle_seconds=300)

        first = await self._async_client(pool, JANE)
        second = await self._async_client(pool, JANE_REORDERED)

        self.assertIs(first, second)
        self.mock_async_factory.assert_called_once()

    async def test_separates_identities(self):
        pool = KubernetesClientPool(max_identities=10, idle_seconds=300)

        jane = await self._async_client(pool, JANE)
        bob = await self._async_client(pool, BOB)
        service_account = await self._async_client(pool, None)

        self.assertEqual(len({id(jane), id(bob), id(service_account)}), 3)

    async def test_same_user_with_other_groups_gets_its_own_client(self):
        pool = KubernetesClientPool(max_identities=10, idle_seconds=300)
        fewer_groups = ImpersonationConfig(username="jane@acme.com", groups=["team-a"])

        self.assertIsNot(await self._async_client(pool, JANE), await self._async_client(pool, fewer_groups))

    async def test_sets_identity_headers_once_at_creation(self):
        pool = KubernetesClientPool(max_identities=10, idle_seconds=300)

        api = await self._async_client(pool, JANE)
        await self._async_client(pool, JANE)

        self.assertEqual(api.user_agent, "ArkAPI")
        self.assertEqual(
            api.set_default_header.call_args_list,
            [call("Impersonate-User", "jane@acme.com"), call("Impersonate-Group", ["team-a", "team-b"])],
        )

    async def test_service_account_client_has_no_impersonation_headers(self):
        pool = KubernetesClientPool(max_identities=10, idle_seconds=300)

        api = await self._sync_client(pool, None)

        api.set_default_header.assert_not_called()

    async def test_concurrent_requests_share_one_client(self):
        pool = KubernetesClientPool(max_identities=10, idle_seconds=300)

        clients = await asyncio.gather(*(self._async_client(pool, JANE) for _ in range(20)))

        self.assertTrue(all(c is clients[0] for c in clients))
        self.mock_async_factory.assert_called_once()


class TestLifecycle(PoolTestCase):

    async def test_closes_idle_clients(self):
        pool = KubernetesClientPool(max_identities=10, idle_seconds=300)
        with patch(f"{MODULE}.time.monotonic", return_value=1000):
            stale = await self._async_client(pool, JANE)
            sync_stale = await self._sync_client(pool, JANE)

        with patch(f"{MODULE}.time.monotonic", return_value=1301):
            fresh = await self._async_client(pool, JANE)
        await asyncio.sleep(0)

        self.assertIsNot(stale, fresh)
        stale.close.assert_awaited_once()
        self.mock_release.assert_called_once_with(sync_stale)

    async def test_keeps_clients_used_within_the_idle_window(self):
        pool = KubernetesClientPool(max_identities=10, idle_seconds=300)
        with patch(f"{MODULE}.time.monotonic", return_value=1000):
            first = await self._async_client(pool, JANE)
        with patch(f"{MODULE}.time.monotonic", return_value=1299):
            second = await self._async_client(pool, JANE)

        self.assertIs(first, second)

    async def test_evicts_the_least_recently_used_identity(self):
        pool = KubernetesClientPool(max_identities=2, idle_seconds=300)
        jane = await self._async_client(pool, JANE)
        bob = await self._async_client(pool, BOB)
        await self._async_client(pool, JANE)

        await self._async_client(pool, None)
        await asyncio.sleep(0)

        bob.close.assert_awaited_once()
        jane.close.assert_not_awaited()
        self.assertIs(await self._async_client(pool, JANE), jane)

    async def test_keeps_clients_in_use_when_the_pool_is_full(self):
        pool = KubernetesClientPool(max_identities=1, idle_seconds=300)

        async with pool.async_api_client(JANE) as held:
            bob = await self._async_client(pool, BOB)
            await asyncio.sleep(0)
            held.close.assert_not_awaited()
            self.assertIs(await self._async_client(pool, JANE), held, "a busy client is still reused")

        self.assertEqual(self.mock_async_factory.call_count, 2)
        await self._async_client(pool, None)
        await asyncio.sleep(0)
        held.close.assert_awaited_once()
        bob.close.assert_awaited_once()

    async def test_shrinks_back_to_the_cap_once_clients_are_idle(self):
        pool = KubernetesClientPool(max_identities=2, idle_seconds=300)
        async with pool.async_api_client(JANE), pool.async_api_client(BOB):
            await self._async_client(pool, None)
        self.assertEqual(len(pool._entries), 3)

        await self._async_client(pool, ImpersonationConfig(username="carol@acme.com", groups=[]))

        self.assertEqual(len(pool._entries), 2)

    async def test_does_not_expire_a_client_in_use(self):
        pool = KubernetesClientPool(max_identities=10, idle_seconds=300)
        with patch(f"{MODULE}.time.monotonic", return_value=1000):
            async with pool.async_api_client(JANE) as held:
                with patch(f"{MODULE}.time.monotonic", return_value=5000):
                    self.assertIs(await self._async_client(pool, JANE), held)

    async def test_releases_the_lease_when_the_body_raises(self):
        pool = KubernetesClientPool(max_identities=1, idle_seconds=300)

        with self.assertRaises(ValueError):
            async with pool.async_api_client(JANE) as api:
                raise ValueError("boom")

        await self._async_client(pool, BOB)
        await asyncio.sleep(0)
        api.close.assert_awaited_once()

    async def test_close_waits_for_clients_in_use(self):
        pool = KubernetesClientPool(max_identities=10, idle_seconds=300)

        async with pool.async_api_client(JANE) as held:
            await pool.close()
            held.close.assert_not_awaited()
        await asyncio.sleep(0)

        held.close.assert_awaited_once()

    async def test_close_releases_every_client(self):
        pool = KubernetesClientPool(max_identities=10, idle_seconds=300)
        jane = await self._async_client(pool, JANE)
        bob_sync = await self._sync_client(pool, BOB)

        await pool.close()

        jane.close.assert_awaited_once()
        self.mock_release.assert_called_once_with(bob_sync)


class TestEventLoops(PoolTestCase):

    async def test_replaces_a_client_created_on_another_loop(self):
        pool = KubernetesClientPool(max_identities=10, idle_seconds=300)
        other_loop = asyncio.new_event_loop()
        self.addCleanup(other_loop.close)
        stale = _async_api_client()
        entry = k8s_clients._Entry(JANE, other_loop)
        entry.async_client = stale
        pool._entries[JANE.cache_key] = entry

        fresh = await self._async_client(pool, JANE)

        self.assertIsNot(fresh, stale)
        stale.close.assert_not_called()


class TestFactories(PoolTestCase):

    def setUp(self):
        super().setUp()
        self.addCleanup(setattr, k8s_clients, "_pool", None)
        k8s_clients._pool = None

    async def test_create_api_client_uses_the_service_account(self):
        async with k8s_clients.create_api_client() as first:
            pass
        async with k8s_clients.get_impersonating_api_client(None) as second:
            pass

        self.assertIs(first, second)
        first.set_default_header.assert_not_called()

    async def test_get_impersonating_api_client_uses_the_identity(self):
        async with k8s_clients.get_impersonating_api_client(JANE) as api:
            pass

        api.set_default_header.assert_any_call("Impersonate-User", "jane@acme.com")

    async def test_with_ark_client_shares_the_pooled_sync_client(self):
        ark_client = MagicMock()
        sdk_context = MagicMock()
        sdk_context.__aenter__ = AsyncMock(return_value=ark_client)
        sdk_context.__aexit__ = AsyncMock(return_value=False)

        with patch(f"{MODULE}.sdk_with_ark_client", return_value=sdk_context) as sdk_with_ark_client:
            async with k8s_clients.with_ark_client("ns", "v1alpha1", JANE) as first:
                pass
            async with k8s_clients.with_ark_client("other-ns", "v1alpha1", JANE):
                pass

        self.assertIs(first, ark_client)
        calls = sdk_with_ark_client.call_args_list
        self.assertEqual(calls[0].args, ("ns", "v1alpha1", JANE))
        self.assertIs(calls[0].kwargs["api_client"], calls[1].kwargs["api_client"])
        self.mock_sync_factory.assert_called_once()

    async def test_close_client_pool_drops_the_pool(self):
        pool = get_client_pool()
        api = await self._async_client(pool, JANE)

        await k8s_clients.close_client_pool()

        api.close.assert_awaited_once()
        self.assertIsNot(get_client_pool(), pool)


class TestConfiguration(unittest.TestCase):

    def setUp(self):
        self.addCleanup(setattr, k8s_clients, "_pool", None)
        k8s_clients._pool = None

    def test_defaults(self):
        pool = get_client_pool()

        self.assertEqual(pool.max_identities, 256)
        self.assertEqual(pool.idle_seconds, 300)

    def test_reads_env(self):
        env = {"ARK_API_K8S_CLIENT_MAX_IDENTITIES": "8", "ARK_API_K8S_CLIENT_IDLE_SECONDS": "30"}
        with patch.dict(os.environ, env):
            pool = get_client_pool()

        self.assertEqual(pool.max_identities, 8)
        self.assertEqual(pool.idle_seconds, 30)

    def test_rejects_invalid_values(self):
        for name, value in [
            ("ARK_API_K8S_CLIENT_MAX_IDENTITIES", "0"),
            ("ARK_API_K8S_CLIENT_IDLE_SECONDS", "-5"),
            ("ARK_API_K8S_CLIENT_IDLE_SECONDS", "five"),
        ]:
            with self.subTest(name=name, value=value), patch.dict(os.environ, {name: value}):
                k8s_clients._pool = None
                with self.assertRaises(ValueError):
                    get_client_pool()


class TestPoolStartup(unittest.IsolatedAsyncioTestCase):

    def setUp(self):
        self.addCleanup(setattr, k8s_clients, "_pool", None)
        k8s_clients._pool = None
        manager = MagicMock()
        manager.initialize = AsyncMock()
        manager.shutdown = AsyncMock()
        for patcher in (
            patch("ark_api.main.init_k8s", AsyncMock()),
            patch("ark_api.main.setup_telemetry"),
            patch("ark_api.main.start_api_key_reaper", return_value=None),
            patch("ark_api.main.get_a2a_manager", return_value=manager),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    async def test_builds_the_pool_at_startup(self):
        from ark_api.main import app, lifespan

        async with lifespan(app):
            self.assertIsNotNone(k8s_clients._pool)

    async def test_invalid_configuration_fails_startup(self):
        from ark_api.main import app, lifespan

        with patch.dict(os.environ, {"ARK_API_K8S_CLIENT_MAX_IDENTITIES": "zero"}), self.assertRaises(ValueError):
            await lifespan(app).__aenter__()
