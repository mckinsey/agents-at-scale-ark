import socket
import threading
import unittest
from unittest.mock import AsyncMock, MagicMock

from ark_sdk import impersonation_patch as ip
from ark_sdk.client import _build_headers
from ark_sdk.impersonation import ImpersonationConfig
from ark_sdk.k8s import SecretClient, apply_impersonation_headers


def _collect(headers, name):
    """All values for `name` across a CIMultiDict / HTTPHeaderDict (repeated keys)."""
    return [v for k, v in headers.items() if k == name]


class TestGroupList(unittest.TestCase):
    def test_list_value(self):
        self.assertEqual(ip._group_list({ip._HEADER: ["a", "b"]}), ["a", "b"])

    def test_values_kept_intact(self):
        self.assertEqual(
            ip._group_list({ip._HEADER: ["a,system:masters", " team "]}),
            ["a,system:masters", " team "],
        )

    def test_no_list(self):
        self.assertIsNone(ip._group_list({ip._HEADER: "a,b"}))
        self.assertIsNone(ip._group_list({"Impersonate-User": "u"}))
        self.assertIsNone(ip._group_list(None))


class _SyncHarness:
    def __init__(self):
        from kubernetes.client import rest as srest

        self.srest = srest
        self.saved = srest.RESTClientObject.request
        self.captured = {}

        def fake(_self, *args, **kwargs):
            self.captured["headers"] = kwargs.get("headers")
            return "ok"

        srest.RESTClientObject.request = fake
        ip._patch_sync()

    def send(self, headers):
        return self.srest.RESTClientObject.request(object(), headers=headers)

    def restore(self):
        self.srest.RESTClientObject.request = self.saved


class _AsyncHarness:
    def __init__(self):
        from kubernetes_asyncio.client import rest as arest

        self.arest = arest
        self.saved = arest.RESTClientObject.request
        self.captured = {}

        async def fake(_self, *args, **kwargs):
            self.captured["headers"] = kwargs.get("headers")
            return "ok"

        arest.RESTClientObject.request = fake
        ip._patch_async()

    async def send(self, headers):
        return await self.arest.RESTClientObject.request(object(), headers=headers)

    def restore(self):
        self.arest.RESTClientObject.request = self.saved


class TestSyncPatch(unittest.TestCase):
    def setUp(self):
        self.h = _SyncHarness()
        self.addCleanup(self.h.restore)

    def test_one_header_per_group(self):
        result = self.h.send({"Impersonate-User": "jane@acme.com", ip._HEADER: ["team-a", "admins"]})
        self.assertEqual(result, "ok")
        hdr = self.h.captured["headers"]
        self.assertEqual(_collect(hdr, ip._HEADER), ["team-a", "admins"])
        self.assertEqual(_collect(hdr, "Impersonate-User"), ["jane@acme.com"])

    def test_single_group_list(self):
        self.h.send({"Impersonate-User": "u", ip._HEADER: ["solo"]})
        self.assertEqual(_collect(self.h.captured["headers"], ip._HEADER), ["solo"])

    def test_comma_in_group_is_not_split(self):
        self.h.send({"Impersonate-User": "u", ip._HEADER: ["a,system:masters"]})
        self.assertEqual(_collect(self.h.captured["headers"], ip._HEADER), ["a,system:masters"])

    def test_ldap_dn_stays_one_group(self):
        self.h.send({"Impersonate-User": "u", ip._HEADER: ["cn=devs,ou=groups,dc=corp", "oidc:team"]})
        self.assertEqual(
            _collect(self.h.captured["headers"], ip._HEADER),
            ["cn=devs,ou=groups,dc=corp", "oidc:team"],
        )

    def test_string_group_value_stays_one_header(self):
        self.h.send({"Impersonate-User": "u", ip._HEADER: "a,b"})
        hdr = self.h.captured["headers"]
        self.assertEqual(_collect(hdr, ip._HEADER), ["a,b"])
        self.assertEqual(_collect(hdr, "Impersonate-User"), ["u"])

    def test_headers_without_impersonation_untouched(self):
        original = {"Accept": "application/json"}
        self.h.send(original)
        self.assertIs(self.h.captured["headers"], original)

    def test_non_latin1_values_encoded_for_latin1_transport(self):
        self.h.send({"Impersonate-User": "Ωmega", ip._HEADER: ["группа"], "Accept": "x"})
        hdr = self.h.captured["headers"]
        self.assertEqual(_collect(hdr, "Impersonate-User"), ["Ωmega".encode().decode("latin-1")])
        self.assertEqual(_collect(hdr, ip._HEADER), ["группа".encode().decode("latin-1")])
        self.assertEqual(_collect(hdr, "Accept"), ["x"])


class TestAsyncPatch(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.h = _AsyncHarness()
        self.addCleanup(self.h.restore)

    async def test_one_header_per_group(self):
        result = await self.h.send({"Impersonate-User": "jane@acme.com", ip._HEADER: ["team-a", "admins"]})
        self.assertEqual(result, "ok")
        hdr = self.h.captured["headers"]
        self.assertEqual(_collect(hdr, ip._HEADER), ["team-a", "admins"])
        self.assertEqual(_collect(hdr, "Impersonate-User"), ["jane@acme.com"])

    async def test_comma_in_group_is_not_split(self):
        await self.h.send({"Impersonate-User": "u", ip._HEADER: ["a,system:masters"]})
        self.assertEqual(_collect(self.h.captured["headers"], ip._HEADER), ["a,system:masters"])

    async def test_ldap_dn_stays_one_group(self):
        await self.h.send({"Impersonate-User": "u", ip._HEADER: ["cn=devs,ou=groups,dc=corp", "oidc:team"]})
        self.assertEqual(
            _collect(self.h.captured["headers"], ip._HEADER),
            ["cn=devs,ou=groups,dc=corp", "oidc:team"],
        )

    async def test_string_value_passes_through_untouched(self):
        original = {"Impersonate-User": "u", ip._HEADER: "a,b"}
        await self.h.send(original)
        self.assertIs(self.h.captured["headers"], original)

    async def test_non_latin1_values_not_re_encoded(self):
        await self.h.send({"Impersonate-User": "Ωmega", ip._HEADER: ["группа"]})
        hdr = self.h.captured["headers"]
        self.assertEqual(_collect(hdr, "Impersonate-User"), ["Ωmega"])
        self.assertEqual(_collect(hdr, ip._HEADER), ["группа"])


_GROUPS = ["team-a", "a,system:masters", "cn=devs,ou=groups,dc=corp"]


class TestSyncApiClientEndToEnd(unittest.TestCase):
    def test_groups_reach_transport_as_separate_headers(self):
        from kubernetes import client as kclient

        ip.apply()
        api = kclient.ApiClient(kclient.Configuration(host="http://k8s.invalid"))
        self.addCleanup(api.close)
        pool = MagicMock()
        pool.request.return_value = MagicMock(status=200)
        api.rest_client.pool_manager = pool

        apply_impersonation_headers(api, ImpersonationConfig(username="jane@acme.com", groups=_GROUPS))
        api.call_api("/api/v1/namespaces", "GET", _preload_content=False)

        headers = pool.request.call_args.kwargs["headers"]
        self.assertEqual(_collect(headers, ip._HEADER), _GROUPS)
        self.assertEqual(_collect(headers, "Impersonate-User"), ["jane@acme.com"])


class TestAsyncApiClientEndToEnd(unittest.IsolatedAsyncioTestCase):
    async def test_groups_reach_transport_as_separate_headers(self):
        from kubernetes_asyncio import client as kclient

        ip.apply()
        api = kclient.ApiClient(kclient.Configuration(host="http://k8s.invalid"))
        self.addAsyncCleanup(api.close)
        pool = MagicMock()
        pool.request = AsyncMock(return_value=MagicMock(status=200))
        pool.close = AsyncMock()
        original_pool = api.rest_client.pool_manager
        self.addAsyncCleanup(original_pool.close)
        api.rest_client.pool_manager = pool

        apply_impersonation_headers(api, ImpersonationConfig(username="jane@acme.com", groups=_GROUPS))
        await api.call_api("/api/v1/namespaces", "GET", _preload_content=False)

        headers = pool.request.call_args.kwargs["headers"]
        self.assertEqual(_collect(headers, ip._HEADER), _GROUPS)
        self.assertEqual(_collect(headers, "Impersonate-User"), ["jane@acme.com"])


NON_LATIN1_IDENTITIES = [
    "Ωmega@qa",
    "группа",
    "山田@qa",
    "\u200buser@qa",
    "élodie@qa",
]


class _WireServer:
    def __init__(self):
        self.requests = []
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen()
        self.host = f"http://127.0.0.1:{self.sock.getsockname()[1]}"
        self.thread = threading.Thread(target=self._serve, daemon=True)
        self.thread.start()

    def _serve(self):
        while True:
            try:
                conn, _ = self.sock.accept()
            except OSError:
                return
            with conn:
                data = b""
                while b"\r\n\r\n" not in data:
                    chunk = conn.recv(65536)
                    if not chunk:
                        break
                    data += chunk
                self.requests.append(data)
                conn.sendall(
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                    b"Content-Length: 2\r\nConnection: close\r\n\r\n{}"
                )

    def header_values(self, name):
        head = self.requests[-1].split(b"\r\n\r\n", 1)[0]
        prefix = name.lower().encode("ascii") + b":"
        return [
            line[len(prefix):].strip().decode("utf-8")
            for line in head.split(b"\r\n")[1:]
            if line.lower().startswith(prefix)
        ]

    def close(self):
        self.sock.close()


class TestNonLatin1IdentitiesOnTheWire(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        ip.apply()
        self.server = _WireServer()
        self.addCleanup(self.server.close)

    def _assert_server_saw(self, username, groups):
        self.assertEqual(self.server.header_values("Impersonate-User"), [username])
        self.assertEqual(self.server.header_values(ip._HEADER), groups)

    def test_sync_client_apply_impersonation_headers(self):
        from kubernetes import client as kclient

        for username in NON_LATIN1_IDENTITIES:
            with self.subTest(username=username):
                api = kclient.ApiClient(kclient.Configuration(host=self.server.host))
                self.addCleanup(api.close)
                apply_impersonation_headers(
                    api, ImpersonationConfig(username=username, groups=NON_LATIN1_IDENTITIES)
                )
                api.call_api("/api/v1/namespaces", "GET", _preload_content=False)
                self._assert_server_saw(username, NON_LATIN1_IDENTITIES)

    def test_sync_client_build_headers(self):
        from kubernetes import client as kclient

        for username in NON_LATIN1_IDENTITIES:
            with self.subTest(username=username):
                api = kclient.ApiClient(kclient.Configuration(host=self.server.host))
                self.addCleanup(api.close)
                headers = _build_headers(
                    ImpersonationConfig(username=username, groups=NON_LATIN1_IDENTITIES)
                )
                for name, value in headers.items():
                    api.set_default_header(name, value)
                api.call_api("/api/v1/namespaces", "GET", _preload_content=False)
                self._assert_server_saw(username, NON_LATIN1_IDENTITIES)

    async def test_async_client_apply_impersonation_headers(self):
        from kubernetes_asyncio import client as kclient

        for username in NON_LATIN1_IDENTITIES:
            with self.subTest(username=username):
                async with kclient.ApiClient(kclient.Configuration(host=self.server.host)) as api:
                    apply_impersonation_headers(
                        api, ImpersonationConfig(username=username, groups=NON_LATIN1_IDENTITIES)
                    )
                    await api.call_api("/api/v1/namespaces", "GET", _preload_content=False)
                self._assert_server_saw(username, NON_LATIN1_IDENTITIES)

    async def test_async_secret_client_with_ark_client_default_headers(self):
        from kubernetes_asyncio import client as kclient

        for username in NON_LATIN1_IDENTITIES:
            with self.subTest(username=username):
                headers = _build_headers(
                    ImpersonationConfig(username=username, groups=NON_LATIN1_IDENTITIES)
                )
                secrets = SecretClient(namespace="default", default_headers=headers)
                async with kclient.ApiClient(kclient.Configuration(host=self.server.host)) as api:
                    secrets._get_api_client(api)
                    await api.call_api("/api/v1/namespaces", "GET", _preload_content=False)
                self._assert_server_saw(username, NON_LATIN1_IDENTITIES)


class TestApplyIdempotent(unittest.TestCase):
    def test_apply_is_idempotent(self):
        from kubernetes.client import rest as srest
        from kubernetes_asyncio.client import rest as arest

        # k8s.py already applied on import; a second apply must not re-wrap.
        ip.apply()
        sync_first = srest.RESTClientObject.request
        async_first = arest.RESTClientObject.request
        ip.apply()
        self.assertIs(srest.RESTClientObject.request, sync_first)
        self.assertIs(arest.RESTClientObject.request, async_first)
        self.assertTrue(
            getattr(srest.RESTClientObject.request, "_ark_group_patch", False)
        )
        self.assertTrue(
            getattr(arest.RESTClientObject.request, "_ark_group_patch", False)
        )


if __name__ == "__main__":
    unittest.main()
