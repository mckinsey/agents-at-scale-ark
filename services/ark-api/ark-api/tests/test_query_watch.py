"""Tests for watch_query, the shared Query phase watcher."""
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from kubernetes_asyncio.client.rest import ApiException

from ark_api.main import app  # noqa: F401
from ark_api.utils.query_watch import QueryDeletedError, watch_query


def query_object(phase, resource_version="1"):
    return {"metadata": {"name": "q", "resourceVersion": resource_version}, "status": {"phase": phase}}


class FakeWatch:
    """Plays one scripted list of events per watch; an Exception item is raised."""

    scripts: list = []
    calls: list = []

    def __init__(self):
        self.script = FakeWatch.scripts.pop(0)

    def stream(self, func, **kwargs):
        FakeWatch.calls.append(kwargs)
        return self

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return None

    async def __aiter__(self):
        for item in self.script:
            if isinstance(item, Exception):
                raise item
            yield item


class TestWatchQuery(unittest.IsolatedAsyncioTestCase):

    def setUp(self):
        FakeWatch.scripts = []
        FakeWatch.calls = []
        self.custom_api = MagicMock()
        api_client = MagicMock()
        api_client.return_value.__aenter__ = AsyncMock(return_value=MagicMock())
        api_client.return_value.__aexit__ = AsyncMock(return_value=False)
        for patcher in (
            patch("ark_api.utils.query_watch.watch.Watch", FakeWatch),
            patch("ark_api.utils.query_watch.client.CustomObjectsApi", return_value=self.custom_api),
            patch("ark_api.utils.query_watch.get_impersonating_api_client", api_client),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)
        self.api_client = api_client

    def _reads(self, *results):
        self.custom_api.get_namespaced_custom_object = AsyncMock(side_effect=list(results))

    async def _collect(self, impersonation=None):
        return [q async for q in watch_query("q", "team-a", impersonation)]

    async def test_stops_after_reading_a_terminal_query(self):
        self._reads(query_object("done"))

        states = await self._collect()

        self.assertEqual([s["status"]["phase"] for s in states], ["done"])
        self.assertEqual(FakeWatch.calls, [])

    async def test_yields_each_change_until_terminal(self):
        self._reads(query_object("pending", "5"))
        FakeWatch.scripts = [[
            {"type": "MODIFIED", "raw_object": query_object("running", "6")},
            {"type": "MODIFIED", "raw_object": query_object("done", "7")},
            {"type": "MODIFIED", "raw_object": query_object("done", "8")},
        ]]

        states = await self._collect()

        self.assertEqual([s["status"]["phase"] for s in states], ["pending", "running", "done"])
        call = FakeWatch.calls[0]
        self.assertEqual(call["resource_version"], "5")
        self.assertEqual(call["namespace"], "team-a")
        self.assertEqual(call["field_selector"], "metadata.name=q")

    async def test_reads_again_when_the_watch_expires(self):
        self._reads(query_object("running", "1"), query_object("running", "9"))
        FakeWatch.scripts = [
            [ApiException(status=410)],
            [{"type": "MODIFIED", "raw_object": query_object("error", "10")}],
        ]

        states = await self._collect()

        self.assertEqual(states[-1]["status"]["phase"], "error")
        self.assertEqual([c["resource_version"] for c in FakeWatch.calls], ["1", "9"])

    async def test_reads_again_when_the_watch_closes(self):
        self._reads(query_object("running", "1"), query_object("canceled", "4"))
        FakeWatch.scripts = [[]]

        states = await self._collect()

        self.assertEqual([s["status"]["phase"] for s in states], ["running", "canceled"])

    async def test_raises_when_the_query_is_deleted(self):
        self._reads(query_object("running"))
        FakeWatch.scripts = [[{"type": "DELETED", "raw_object": query_object("running")}]]

        with self.assertRaises(QueryDeletedError):
            await self._collect()

    async def test_raises_when_the_query_cannot_be_read(self):
        self._reads(ApiException(status=404))

        with self.assertRaises(ApiException):
            await self._collect()

    async def test_raises_other_watch_errors(self):
        self._reads(query_object("running"))
        FakeWatch.scripts = [[ApiException(status=403)]]

        with self.assertRaises(ApiException) as ctx:
            await self._collect()
        self.assertEqual(ctx.exception.status, 403)

    async def test_watches_as_the_impersonated_identity(self):
        self._reads(query_object("done"))
        impersonation = MagicMock()

        await self._collect(impersonation)

        self.api_client.assert_called_once_with(impersonation)


if __name__ == "__main__":
    unittest.main()
