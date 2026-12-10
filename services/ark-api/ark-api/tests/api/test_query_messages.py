import os
import unittest
from unittest.mock import patch, AsyncMock, MagicMock

os.environ["AUTH_MODE"] = "open"

from fastapi import HTTPException
from fastapi.testclient import TestClient
from ark_api.main import app

client = TestClient(app)


def _query_dict(conversation_id="conv-1", memory=None, namespace="default"):
    spec = {"input": "hi"}
    if memory is not None:
        spec["memory"] = memory
    status = {}
    if conversation_id:
        status["conversationId"] = conversation_id
    return {
        "metadata": {"name": "q-1", "namespace": namespace},
        "spec": spec,
        "status": status,
    }


def _memory_dict(name="default"):
    return {
        "metadata": {"name": name},
        "status": {"lastResolvedAddress": "http://broker:3000"},
    }


def _record(sequence, content):
    return {
        "conversation_id": "conv-1",
        "query_id": "q-1",
        "sequence": sequence,
        "message": {"role": "assistant", "content": content},
    }


def _ark_client(query, memory):
    ark = MagicMock()
    ark.queries.a_get = AsyncMock(return_value=MagicMock(to_dict=lambda: query))
    ark.memories.a_get = AsyncMock(return_value=MagicMock(to_dict=lambda: memory))
    return ark


def _ctx(ark):
    ctx = MagicMock()
    ctx.__aenter__ = AsyncMock(return_value=ark)
    ctx.__aexit__ = AsyncMock(return_value=False)
    return ctx


class TestGetQueryMessages(unittest.TestCase):

    @patch("ark_api.api.v1.queries.fetch_memory_service_data", new_callable=AsyncMock)
    @patch("ark_api.api.v1.queries.with_ark_client")
    def test_returns_messages_for_query_in_sequence_order(self, mock_with_client, mock_fetch):
        mock_with_client.return_value = _ctx(_ark_client(_query_dict(), _memory_dict()))
        mock_fetch.return_value = {
            "items": [_record(2, "second"), _record(1, "first")],
            "hasMore": False,
            "nextCursor": None,
        }

        response = client.get("/v1/queries/q-1/messages")

        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertEqual(data["conversationId"], "conv-1")
        self.assertEqual([m["content"] for m in data["items"]], ["first", "second"])
        args, kwargs = mock_fetch.call_args
        self.assertEqual(args[1], "/messages")
        self.assertEqual(kwargs["params"], {"conversation_id": "conv-1", "query_id": "q-1"})

    @patch("ark_api.api.v1.queries.fetch_memory_service_data", new_callable=AsyncMock)
    @patch("ark_api.api.v1.queries.with_ark_client")
    def test_empty_items_when_query_has_no_conversation_id(self, mock_with_client, mock_fetch):
        mock_with_client.return_value = _ctx(
            _ark_client(_query_dict(conversation_id=None), _memory_dict())
        )

        response = client.get("/v1/queries/q-1/messages")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["items"], [])
        mock_fetch.assert_not_called()

    @patch("ark_api.api.v1.queries.fetch_memory_service_data", new_callable=AsyncMock)
    @patch("ark_api.api.v1.queries.with_ark_client")
    def test_follows_pagination(self, mock_with_client, mock_fetch):
        mock_with_client.return_value = _ctx(_ark_client(_query_dict(), _memory_dict()))
        mock_fetch.side_effect = [
            {"items": [_record(1, "a")], "hasMore": True, "nextCursor": 5},
            {"items": [_record(6, "b")], "hasMore": False, "nextCursor": None},
        ]

        response = client.get("/v1/queries/q-1/messages")

        self.assertEqual(response.status_code, 200)
        self.assertEqual([m["content"] for m in response.json()["items"]], ["a", "b"])
        self.assertEqual(mock_fetch.call_count, 2)
        self.assertEqual(mock_fetch.call_args_list[1].kwargs["params"]["cursor"], "5")

    @patch("ark_api.api.v1.queries.fetch_memory_service_data", new_callable=AsyncMock)
    @patch("ark_api.api.v1.queries.with_ark_client")
    def test_uses_memory_namespace_from_spec(self, mock_with_client, mock_fetch):
        query_ark = _ark_client(_query_dict(memory={"name": "m", "namespace": "other"}), _memory_dict("m"))
        memory_ark = _ark_client(_query_dict(), _memory_dict("m"))
        mock_with_client.side_effect = [_ctx(query_ark), _ctx(memory_ark)]
        mock_fetch.return_value = {"items": [], "hasMore": False, "nextCursor": None}

        response = client.get("/v1/queries/q-1/messages")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(mock_with_client.call_args_list[1].args[0], "other")
        memory_ark.memories.a_get.assert_awaited_once_with("m")

    @patch("ark_api.api.v1.queries.fetch_memory_service_data", new_callable=AsyncMock)
    @patch("ark_api.api.v1.queries.with_ark_client")
    def test_defaults_memory_name_to_default(self, mock_with_client, mock_fetch):
        ark = _ark_client(_query_dict(), _memory_dict())
        mock_with_client.return_value = _ctx(ark)
        mock_fetch.return_value = {"items": [], "hasMore": False, "nextCursor": None}

        client.get("/v1/queries/q-1/messages")

        ark.memories.a_get.assert_awaited_once_with("default")

    @patch("ark_api.api.v1.queries.fetch_memory_service_data", new_callable=AsyncMock)
    @patch("ark_api.api.v1.queries.with_ark_client")
    def test_propagates_memory_unavailable(self, mock_with_client, mock_fetch):
        mock_with_client.return_value = _ctx(_ark_client(_query_dict(), _memory_dict()))
        mock_fetch.side_effect = HTTPException(status_code=503, detail="down")

        response = client.get("/v1/queries/q-1/messages")

        self.assertEqual(response.status_code, 503)
