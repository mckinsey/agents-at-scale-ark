"""Tests for GET /v1/queries/{name}/trace."""
import json
import unittest
from unittest.mock import AsyncMock, MagicMock, Mock, patch

from fastapi.testclient import TestClient

from ark_api.main import app

TOOL_TRACE = [
    {"role": "assistant", "content": "", "tool_calls": [{"id": "call-1"}]},
    {"role": "tool", "tool_call_id": "call-1", "content": "result"},
    {"role": "assistant", "content": "answer"},
]


def query_dict(conditions=None, raw=json.dumps(TOOL_TRACE), content="answer"):
    return {
        "metadata": {"name": "q1", "namespace": "team-a", "uid": "uid-1"},
        "spec": {"input": "hi", "target": {"type": "agent", "name": "a"}},
        "status": {
            "phase": "done",
            "conditions": conditions or [],
            "response": {"content": content, "raw": raw, "phase": "done"},
        },
    }


def condition(condition_type, status="True", reason="x"):
    return {"type": condition_type, "status": status, "reason": reason, "message": "", "lastTransitionTime": "2026-01-01T00:00:00Z"}


BROKER = "http://ark-broker.team-a.svc.cluster.local:80"


def memory(address="http://memory.team-a.svc.cluster.local"):
    m = Mock()
    m.to_dict.return_value = {"metadata": {"name": "default"}, "status": {"lastResolvedAddress": address}}
    return m


def broker_client(status_code=200, body=None):
    response = Mock(status_code=status_code)
    response.json.return_value = body
    http = MagicMock()
    http.get = AsyncMock(return_value=response)
    http.__aenter__ = AsyncMock(return_value=http)
    http.__aexit__ = AsyncMock(return_value=None)
    return http


class TestQueryTrace(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(app)
        patcher = patch("ark_api.api.v1.queries.with_ark_client")
        self.addCleanup(patcher.stop)
        self.ark = AsyncMock()
        patcher.start().return_value.__aenter__.return_value = self.ark
        self.ark.memories.a_get = AsyncMock(return_value=memory())
        configured = patch("ark_api.services.query_trace.configured_broker_address", AsyncMock(return_value=BROKER))
        self.addCleanup(configured.stop)
        self.configured = configured.start()

    def given_query(self, query):
        result = Mock()
        result.to_dict.return_value = query
        self.ark.queries.a_get = AsyncMock(return_value=result)

    @patch("ark_api.services.query_trace.httpx.AsyncClient")
    def test_returns_the_broker_trace_when_it_is_stored(self, async_client):
        full = TOOL_TRACE + [{"role": "tool", "content": "x" * 10}]
        http = broker_client(body={"messages": full, "stored_at": "2026-12-14T10:00:00Z"})
        async_client.return_value = http
        self.given_query(query_dict([condition("TraceStored"), condition("ResponseTruncated")]))

        response = self.client.get("/v1/queries/q1/trace?namespace=team-a")

        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual(body["source"], "broker")
        self.assertTrue(body["complete"])
        self.assertEqual(body["messages"], full)
        self.assertEqual(body["storedAt"], "2026-12-14T10:00:00Z")
        http.get.assert_awaited_once_with(f"{BROKER}/query-traces/uid-1")
        self.configured.assert_awaited_once_with("team-a")

    @patch("ark_api.services.query_trace.httpx.AsyncClient")
    def test_does_not_call_the_broker_without_a_stored_trace(self, async_client):
        self.given_query(query_dict([condition("TraceStored", "False")]))

        body = self.client.get("/v1/queries/q1/trace").json()

        async_client.assert_not_called()
        self.assertEqual(body["source"], "status")
        self.assertTrue(body["complete"])
        self.assertEqual(body["messages"], TOOL_TRACE)

    @patch("ark_api.services.query_trace.httpx.AsyncClient")
    def test_falls_back_to_the_status_when_the_broker_lost_the_trace(self, async_client):
        async_client.return_value = broker_client(status_code=404)
        self.given_query(query_dict([condition("TraceStored"), condition("ResponseTruncated")]))

        body = self.client.get("/v1/queries/q1/trace").json()

        self.assertEqual(body["source"], "status")
        self.assertFalse(body["complete"], "a truncated status copy is not the complete trace")
        self.assertEqual(body["messages"], TOOL_TRACE)

    @patch("ark_api.services.query_trace.httpx.AsyncClient")
    def test_marks_the_answer_only_status_as_incomplete_when_the_broker_lost_the_trace(self, async_client):
        async_client.return_value = broker_client(status_code=404)
        answer_only = json.dumps([{"role": "assistant", "content": "answer"}])
        self.given_query(query_dict([condition("TraceStored", reason="Stored")], raw=answer_only))

        body = self.client.get("/v1/queries/q1/trace").json()

        self.assertEqual(body["source"], "status")
        self.assertFalse(body["complete"])
        self.assertEqual(body["messages"], [{"role": "assistant", "content": "answer"}])

    @patch("ark_api.services.query_trace.httpx.AsyncClient")
    def test_keeps_the_status_copy_complete_when_the_trace_was_only_in_memory(self, async_client):
        async_client.return_value = broker_client(status_code=404)
        self.given_query(query_dict([condition("TraceStored", reason="StoredInMemory")]))

        body = self.client.get("/v1/queries/q1/trace").json()

        self.assertEqual(body["source"], "status")
        self.assertTrue(body["complete"])
        self.assertEqual(body["messages"], TOOL_TRACE)

    @patch("ark_api.services.query_trace.httpx.AsyncClient")
    def test_falls_back_to_the_status_when_the_broker_is_unreachable(self, async_client):
        http = broker_client()
        http.get = AsyncMock(side_effect=Exception("connection refused"))
        async_client.return_value = http
        self.given_query(query_dict([condition("TraceStored")]))

        body = self.client.get("/v1/queries/q1/trace").json()

        self.assertEqual(body["source"], "status")
        self.assertEqual(body["messages"], TOOL_TRACE)

    @patch("ark_api.services.query_trace.httpx.AsyncClient")
    def test_reads_the_memory_broker_when_the_namespace_has_no_broker_config(self, async_client):
        http = broker_client(body={"messages": TOOL_TRACE})
        async_client.return_value = http
        self.configured.return_value = None
        self.given_query(query_dict([condition("TraceStored")]))

        body = self.client.get("/v1/queries/q1/trace").json()

        self.assertEqual(body["source"], "broker")
        http.get.assert_awaited_once_with("http://memory.team-a.svc.cluster.local/query-traces/uid-1")

    @patch("ark_api.services.query_trace.httpx.AsyncClient")
    def test_falls_back_when_no_broker_can_be_found(self, async_client):
        self.configured.return_value = None
        self.ark.memories.a_get = AsyncMock(side_effect=Exception("not found"))
        self.given_query(query_dict([condition("TraceStored")]))

        body = self.client.get("/v1/queries/q1/trace").json()

        async_client.assert_not_called()
        self.assertEqual(body["source"], "status")

    def test_falls_back_to_the_answer_when_raw_is_not_a_message_list(self):
        self.given_query(query_dict(raw="{}", content="final answer"))

        body = self.client.get("/v1/queries/q1/trace").json()

        self.assertEqual(body["messages"], [{"role": "assistant", "content": "final answer"}])
        self.assertFalse(body["complete"])

    def test_falls_back_to_the_answer_when_raw_is_not_valid_json(self):
        self.given_query(query_dict(raw="not json", content="final answer"))

        body = self.client.get("/v1/queries/q1/trace").json()

        self.assertEqual(body["messages"], [{"role": "assistant", "content": "final answer"}])
        self.assertFalse(body["complete"])

    def test_returns_an_empty_trace_for_a_query_without_a_response(self):
        query = query_dict()
        query["status"] = {"phase": "running"}
        self.given_query(query)

        body = self.client.get("/v1/queries/q1/trace").json()

        self.assertEqual(body["messages"], [])
        self.assertFalse(body["complete"])

    def test_answers_404_for_a_missing_query(self):
        from kubernetes_asyncio.client.rest import ApiException

        self.ark.queries.a_get = AsyncMock(side_effect=ApiException(status=404, reason="Not Found"))

        response = self.client.get("/v1/queries/missing/trace")

        self.assertEqual(response.status_code, 404)


class TestBrokerEndpointFromConfigMap(unittest.TestCase):
    def endpoint(self, data, namespace="team-a"):
        from ark_api.services.query_trace import broker_endpoint_from_config_map

        return broker_endpoint_from_config_map(data, namespace)

    def test_uses_the_service_in_the_config_map_namespace(self):
        self.assertEqual(
            self.endpoint({"enabled": "true", "serviceRef": "name: ark-broker\nport: \"http\"\n"}),
            "http://ark-broker.team-a.svc.cluster.local:80",
        )

    def test_honours_an_explicit_namespace_and_port(self):
        self.assertEqual(
            self.endpoint({"enabled": "true", "serviceRef": "name: ark-broker\nnamespace: shared\nport: 8080"}),
            "http://ark-broker.shared.svc.cluster.local:8080",
        )

    def test_maps_https_to_443(self):
        self.assertEqual(
            self.endpoint({"enabled": "true", "serviceRef": "name: ark-broker\nport: https"}),
            "http://ark-broker.team-a.svc.cluster.local:443",
        )

    def test_ignores_a_disabled_config(self):
        self.assertIsNone(self.endpoint({"enabled": "false", "serviceRef": "name: ark-broker"}))

    def test_rejects_a_service_name_that_is_not_a_dns_label(self):
        self.assertIsNone(self.endpoint({"enabled": "true", "serviceRef": "name: evil.example.com/x"}))
        self.assertIsNone(self.endpoint({"enabled": "true", "serviceRef": "port: http"}))


class TestConfiguredBrokerAddress(unittest.IsolatedAsyncioTestCase):
    async def address(self, read):
        from ark_api.services import query_trace

        api_context = MagicMock()
        api_context.__aenter__ = AsyncMock(return_value=Mock())
        api_context.__aexit__ = AsyncMock(return_value=False)
        core = Mock(read_namespaced_config_map=read)
        with patch.object(query_trace, "create_api_client", return_value=api_context), \
                patch.object(query_trace.client, "CoreV1Api", return_value=core):
            return await query_trace.configured_broker_address("team-a"), read

    async def test_reads_ark_config_broker_in_the_query_namespace(self):
        config_map = Mock(data={"enabled": "true", "serviceRef": "name: ark-broker\nport: http"})

        address, read = await self.address(AsyncMock(return_value=config_map))

        self.assertEqual(address, "http://ark-broker.team-a.svc.cluster.local:80")
        read.assert_awaited_once_with("ark-config-broker", "team-a")

    async def test_answers_none_when_the_config_map_is_missing_or_forbidden(self):
        from kubernetes_asyncio.client.rest import ApiException

        for status in (404, 403):
            address, _ = await self.address(AsyncMock(side_effect=ApiException(status=status)))
            self.assertIsNone(address, status)

    async def test_answers_none_when_the_api_server_is_unreachable(self):
        with self.assertLogs("ark_api.services.query_trace", level="WARNING") as logs:
            address, _ = await self.address(AsyncMock(side_effect=ConnectionError("refused")))

        self.assertIsNone(address)
        self.assertIn("ConnectionError", logs.output[0])
