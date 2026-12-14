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


def condition(condition_type, status="True"):
    return {"type": condition_type, "status": status, "reason": "x", "message": "", "lastTransitionTime": "2026-01-01T00:00:00Z"}


def memory(address="http://ark-broker.team-a.svc.cluster.local"):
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
        self.ark.memories.a_list = AsyncMock(return_value=[memory()])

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
        http.get.assert_awaited_once_with("http://ark-broker.team-a.svc.cluster.local/query-traces/uid-1")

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
    def test_falls_back_to_the_status_when_the_broker_is_unreachable(self, async_client):
        http = broker_client()
        http.get = AsyncMock(side_effect=Exception("connection refused"))
        async_client.return_value = http
        self.given_query(query_dict([condition("TraceStored")]))

        body = self.client.get("/v1/queries/q1/trace").json()

        self.assertEqual(body["source"], "status")
        self.assertEqual(body["messages"], TOOL_TRACE)

    @patch("ark_api.services.query_trace.httpx.AsyncClient")
    def test_falls_back_when_no_memory_points_at_the_broker(self, async_client):
        self.ark.memories.a_list = AsyncMock(return_value=[])
        self.given_query(query_dict([condition("TraceStored")]))

        body = self.client.get("/v1/queries/q1/trace").json()

        async_client.assert_not_called()
        self.assertEqual(body["source"], "status")

    def test_falls_back_to_the_answer_when_raw_is_not_a_message_list(self):
        self.given_query(query_dict(raw="{}", content="final answer"))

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
