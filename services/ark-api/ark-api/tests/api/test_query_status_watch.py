"""Tests for GET /v1/queries/{name}/watch."""
import asyncio
import json
import os
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from fastapi.testclient import TestClient
from kubernetes.client.exceptions import ApiException as SyncApiException
from kubernetes_asyncio.client.rest import ApiException

os.environ["AUTH_MODE"] = "open"

import ark_api.main  # noqa: F401
from ark_api.utils.query_watch import QueryDeletedError


def query_object(phase, resource_version):
    return {
        "metadata": {"name": "q", "namespace": "team-a", "resourceVersion": resource_version},
        "spec": {"type": "user", "input": "hi"},
        "status": {"phase": phase, "response": {"content": f"{phase} answer"}},
    }


def parse_sse(text):
    events = []
    for block in text.split("\n\n"):
        if not block.strip():
            continue
        if block.startswith(":"):
            events.append(("comment", block))
            continue
        fields = dict(line.split(": ", 1) for line in block.split("\n"))
        events.append((fields["event"], json.loads(fields["data"])))
    return events


def fake_watch(*items, delay=0.0):
    async def watch(query_name, namespace, impersonation):
        for item in items:
            if delay:
                await asyncio.sleep(delay)
            if isinstance(item, Exception):
                raise item
            yield item
    return MagicMock(side_effect=watch)


class TestWatchQueryStatus(unittest.TestCase):

    def setUp(self):
        from ark_api.main import app
        self.client = TestClient(app)
        self.ark = MagicMock()
        self.ark.namespace = "team-a"
        self.ark.queries.a_get = AsyncMock(return_value=MagicMock())
        ctx = MagicMock()
        ctx.__aenter__ = AsyncMock(return_value=self.ark)
        ctx.__aexit__ = AsyncMock(return_value=False)
        patcher = patch("ark_api.api.v1.queries.with_ark_client", return_value=ctx)
        patcher.start()
        self.addCleanup(patcher.stop)

    def _watch(self, watch):
        patcher = patch("ark_api.api.v1.queries.watch_query", watch)
        patcher.start()
        self.addCleanup(patcher.stop)
        return self.client.get("/v1/queries/q/watch?namespace=team-a")

    def test_streams_status_changes_then_the_final_query(self):
        watch = fake_watch(
            query_object("pending", "1"),
            query_object("running", "2"),
            query_object("done", "3"),
        )

        response = self._watch(watch)

        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.headers["content-type"].startswith("text/event-stream"))
        self.assertEqual(response.headers["x-accel-buffering"], "no")
        events = parse_sse(response.text)
        self.assertEqual([e[0] for e in events], ["status", "status", "final"])
        self.assertEqual(events[-1][1]["status"]["response"]["content"], "done answer")
        self.assertEqual(events[-1][1]["name"], "q")
        watch.assert_called_once_with("q", "team-a", None)

    def test_skips_repeated_reads_of_the_same_version(self):
        response = self._watch(fake_watch(
            query_object("running", "2"),
            query_object("running", "2"),
            query_object("error", "3"),
        ))

        self.assertEqual([e[0] for e in parse_sse(response.text)], ["status", "final"])

    def test_sends_a_comment_while_nothing_changes(self):
        with patch("ark_api.api.v1.queries.WATCH_KEEPALIVE_SECONDS", 0.01):
            response = self._watch(fake_watch(query_object("done", "1"), delay=0.05))

        events = parse_sse(response.text)
        self.assertEqual(events[0], ("comment", ": keepalive"))
        self.assertEqual(events[-1][0], "final")

    def test_ends_the_stream_when_the_watch_ends(self):
        response = self._watch(fake_watch(query_object("running", "1")))

        events = parse_sse(response.text)
        self.assertEqual([e[0] for e in events], ["status"])

    def test_reports_a_deleted_query(self):
        response = self._watch(fake_watch(query_object("running", "1"), QueryDeletedError("q")))

        events = parse_sse(response.text)
        self.assertEqual(events[-1], ("error", {"code": "query_deleted", "message": "Query was deleted"}))

    def test_reports_a_watch_the_user_may_not_open(self):
        response = self._watch(fake_watch(ApiException(status=403, reason="Forbidden")))

        events = parse_sse(response.text)
        self.assertEqual(events, [("error", {"code": "watch_failed", "status": 403, "message": "Forbidden"})])

    def test_returns_404_before_streaming_when_the_query_is_missing(self):
        self.ark.queries.a_get = AsyncMock(side_effect=SyncApiException(status=404, reason="Not Found"))
        watch = fake_watch()

        response = self._watch(watch)

        self.assertEqual(response.status_code, 404)
        watch.assert_not_called()


if __name__ == "__main__":
    unittest.main()
