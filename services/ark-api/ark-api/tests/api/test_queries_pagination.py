"""Tests for /v1/queries pagination and search."""
import os
import unittest
from types import SimpleNamespace
from datetime import datetime, timezone, timedelta
from unittest.mock import AsyncMock, Mock, patch
from fastapi.testclient import TestClient
from kubernetes.client.exceptions import ApiException

os.environ["AUTH_MODE"] = "open"


def _query_item(name: str, input_text, offset_seconds: int = 0):
    """Build a fake ark_client query list item."""
    created = (datetime(2026, 1, 1, tzinfo=timezone.utc)
               + timedelta(seconds=offset_seconds)).isoformat().replace("+00:00", "Z")
    query = {
        "metadata": {
            "name": name,
            "namespace": "default",
            "creationTimestamp": created,
        },
        "spec": {"type": "user", "input": input_text},
        "status": {"phase": "done"},
    }
    return SimpleNamespace(
        metadata=query["metadata"],
        spec=SimpleNamespace(input=input_text),
        to_dict=Mock(return_value=query),
    )


def _batches(items, batch_size=None):
    """Serve items like Kubernetes list pagination: limit-sized batches linked by continue tokens."""
    def list_page(limit, continue_token=None):
        size = batch_size or limit
        start = int(continue_token or 0)
        end = start + size
        return SimpleNamespace(
            items=items[start:end],
            continue_token=str(end) if end < len(items) else None,
            remaining_item_count=None,
        )
    return list_page


class TestQueriesPagination(unittest.TestCase):
    def setUp(self):
        from ark_api.main import app
        self.client = TestClient(app)

    def _patch_ark_client(self, items, batch_size=None):
        """Patch with_ark_client so queries.a_list_page serves the given items in batches."""
        self.ark = AsyncMock()
        self.ark.queries.a_list_page = AsyncMock(side_effect=_batches(items, batch_size))
        ctx = AsyncMock()
        ctx.__aenter__.return_value = self.ark
        ctx.__aexit__.return_value = None
        return patch("ark_api.api.v1.queries.with_ark_client", return_value=ctx)

    def test_default_page_and_size(self):
        items = [_query_item(f"q-{i}", f"input {i}", i) for i in range(30)]
        with self._patch_ark_client(items):
            r = self.client.get("/v1/queries")
        self.assertEqual(r.status_code, 200)
        body = r.json()
        self.assertEqual(body["page"], 1)
        self.assertEqual(body["page_size"], 25)
        self.assertEqual(body["total"], 30)
        self.assertEqual(body["count"], 25)
        self.assertEqual(len(body["items"]), 25)

    def test_page_two_returns_remainder(self):
        items = [_query_item(f"q-{i}", f"input {i}", i) for i in range(30)]
        with self._patch_ark_client(items):
            r = self.client.get("/v1/queries?page=2")
        body = r.json()
        self.assertEqual(body["page"], 2)
        self.assertEqual(body["count"], 5)
        self.assertEqual(len(body["items"]), 5)

    def test_page_size_max_100_accepted(self):
        items = [_query_item(f"q-{i}", "x", i) for i in range(200)]
        with self._patch_ark_client(items):
            r = self.client.get("/v1/queries?page_size=100")
        body = r.json()
        self.assertEqual(body["page_size"], 100)
        self.assertEqual(len(body["items"]), 100)

    def test_page_size_over_100_returns_422(self):
        with self._patch_ark_client([]):
            r = self.client.get("/v1/queries?page_size=500")
        self.assertEqual(r.status_code, 422)

    def test_page_zero_returns_422(self):
        with self._patch_ark_client([]):
            r = self.client.get("/v1/queries?page=0")
        self.assertEqual(r.status_code, 422)

    def test_page_size_zero_returns_422(self):
        with self._patch_ark_client([]):
            r = self.client.get("/v1/queries?page_size=0")
        self.assertEqual(r.status_code, 422)

    def test_page_beyond_range_returns_empty_items(self):
        items = [_query_item(f"q-{i}", f"input {i}", i) for i in range(30)]
        with self._patch_ark_client(items):
            r = self.client.get("/v1/queries?page=999")
        self.assertEqual(r.status_code, 200)
        body = r.json()
        self.assertEqual(body["total"], 30)
        self.assertEqual(body["count"], 0)
        self.assertEqual(body["items"], [])
        self.assertEqual(body["page"], 999)

    def test_search_over_max_length_returns_422(self):
        with self._patch_ark_client([]):
            r = self.client.get("/v1/queries?search=" + "a" * 201)
        self.assertEqual(r.status_code, 422)

    def test_sort_newest_first(self):
        items = [
            _query_item("old", "old", 0),
            _query_item("new", "new", 1000),
            _query_item("mid", "mid", 500),
        ]
        with self._patch_ark_client(items):
            r = self.client.get("/v1/queries")
        names = [it["name"] for it in r.json()["items"]]
        self.assertEqual(names, ["new", "mid", "old"])

    def test_search_string_input_case_insensitive(self):
        items = [
            _query_item("q1", "Hello World", 0),
            _query_item("q2", "goodbye", 1),
            _query_item("q3", "HELLO there", 2),
        ]
        with self._patch_ark_client(items):
            r = self.client.get("/v1/queries?search=hello")
        body = r.json()
        self.assertEqual(body["total"], 2)
        names = sorted(it["name"] for it in body["items"])
        self.assertEqual(names, ["q1", "q3"])

    def test_search_chat_messages_input(self):
        messages = [
            {"role": "user", "content": "what is the weather?"},
            {"role": "assistant", "content": "I don't know"},
        ]
        items = [
            _query_item("q1", messages, 0),
            _query_item("q2", [{"role": "user", "content": "unrelated"}], 1),
        ]
        with self._patch_ark_client(items):
            r = self.client.get("/v1/queries?search=weather")
        body = r.json()
        self.assertEqual(body["total"], 1)
        self.assertEqual(body["items"][0]["name"], "q1")

    def test_total_reflects_filtered_count(self):
        items = [_query_item(f"q-{i}", "match" if i < 3 else "no", i) for i in range(10)]
        with self._patch_ark_client(items):
            r = self.client.get("/v1/queries?search=match&page=1&page_size=2")
        body = r.json()
        self.assertEqual(body["total"], 3)
        self.assertEqual(body["count"], 2)

    def test_empty_namespace_returns_empty_page(self):
        with self._patch_ark_client([]):
            r = self.client.get("/v1/queries")
        body = r.json()
        self.assertEqual(body["total"], 0)
        self.assertEqual(body["items"], [])
        self.assertEqual(r.status_code, 200)

    def test_search_multimodal_content_parts(self):
        messages = [
            {"role": "user", "content": [
                {"type": "text", "text": "please describe this"},
                {"type": "image_url", "image_url": {"url": "http://x"}},
            ]}
        ]
        items = [
            _query_item("q1", messages, 0),
            _query_item("q2", [{"role": "user", "content": [{"type": "text", "text": "other"}]}], 1),
        ]
        with self._patch_ark_client(items):
            r = self.client.get("/v1/queries?search=describe")
        body = r.json()
        self.assertEqual(body["total"], 1)
        self.assertEqual(body["items"][0]["name"], "q1")

    def test_walks_every_batch_for_order_total_and_search(self):
        items = [_query_item(f"q-{i:03d}", "match" if i % 2 else "other", i) for i in range(250)]
        with self._patch_ark_client(items, batch_size=40):
            r = self.client.get("/v1/queries?page=2&page_size=10&search=match")
        body = r.json()
        self.assertEqual(body["total"], 125)
        self.assertEqual(
            [i["name"] for i in body["items"]],
            [f"q-{i:03d}" for i in range(229, 209, -2)],
        )
        self.assertEqual(self.ark.queries.a_list_page.await_count, 7)

    def test_reads_kubernetes_in_bounded_batches(self):
        items = [_query_item(f"q-{i}", "x", i) for i in range(5)]
        with self._patch_ark_client(items):
            self.client.get("/v1/queries")
        call = self.ark.queries.a_list_page.await_args
        self.assertEqual(call.kwargs["limit"], 100)
        self.assertIsNone(call.kwargs["continue_token"])

    def test_passes_continue_token_to_next_batch(self):
        items = [_query_item(f"q-{i}", "x", i) for i in range(150)]
        with self._patch_ark_client(items):
            r = self.client.get("/v1/queries")
        tokens = [c.kwargs["continue_token"] for c in self.ark.queries.a_list_page.await_args_list]
        self.assertEqual(tokens, [None, "100"])
        self.assertEqual(r.json()["total"], 150)

    def test_newest_first_across_batches_when_kubernetes_returns_name_order(self):
        names_by_age = ["zeta", "alpha", "mike", "bravo"]
        items = sorted(
            (_query_item(name, "x", age) for age, name in enumerate(names_by_age)),
            key=lambda item: item.metadata["name"],
        )
        with self._patch_ark_client(items, batch_size=1):
            r = self.client.get("/v1/queries?page_size=3")
        self.assertEqual([i["name"] for i in r.json()["items"]], ["bravo", "mike", "alpha"])

    def test_converts_only_the_returned_page(self):
        items = [_query_item(f"q-{i}", "x", i) for i in range(30)]
        with self._patch_ark_client(items, batch_size=10):
            self.client.get("/v1/queries?page=2&page_size=5")
        converted = sorted(item.metadata["name"] for item in items if item.to_dict.called)
        self.assertEqual(converted, [f"q-{i}" for i in range(20, 25)])

    def test_restarts_the_walk_when_the_continue_token_expires(self):
        items = [_query_item(f"q-{i}", "x", i) for i in range(150)]
        serve = _batches(items)
        expired = ApiException(status=410, reason="Gone")
        self.ark = AsyncMock()
        self.ark.queries.a_list_page = AsyncMock(side_effect=[serve(100), expired, serve(100), serve(100, "100")])
        ctx = AsyncMock()
        ctx.__aenter__.return_value = self.ark
        with patch("ark_api.api.v1.queries.with_ark_client", return_value=ctx):
            r = self.client.get("/v1/queries")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["total"], 150)
        tokens = [c.kwargs["continue_token"] for c in self.ark.queries.a_list_page.await_args_list]
        self.assertEqual(tokens, [None, "100", None, "100"])

    def test_fails_when_the_continue_token_expires_twice(self):
        items = [_query_item(f"q-{i}", "x", i) for i in range(150)]
        serve = _batches(items)
        expired = ApiException(status=410, reason="Gone")
        self.ark = AsyncMock()
        self.ark.queries.a_list_page = AsyncMock(side_effect=[serve(100), expired, serve(100), expired])
        ctx = AsyncMock()
        ctx.__aenter__.return_value = self.ark
        with patch("ark_api.api.v1.queries.with_ark_client", return_value=ctx):
            r = self.client.get("/v1/queries")
        self.assertGreaterEqual(r.status_code, 400)
        self.assertEqual(self.ark.queries.a_list_page.await_count, 4)

    def test_does_not_retry_other_kubernetes_errors(self):
        self.ark = AsyncMock()
        self.ark.queries.a_list_page = AsyncMock(side_effect=ApiException(status=403, reason="Forbidden"))
        ctx = AsyncMock()
        ctx.__aenter__.return_value = self.ark
        with patch("ark_api.api.v1.queries.with_ark_client", return_value=ctx):
            r = self.client.get("/v1/queries")
        self.assertEqual(r.status_code, 403)
        self.assertEqual(self.ark.queries.a_list_page.await_count, 1)
