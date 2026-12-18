"""Tests for how the A2A gateway waits on, cancels and times out queries."""
import asyncio
import os
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

from a2a.types import Part, TaskState

os.environ["AUTH_MODE"] = "open"

from ark_api.main import app  # noqa: F401
from ark_api.api.v1.a2agw import query as query_module
from ark_api.api.v1.a2agw.execution import ARKAgentExecutor
from ark_api.api.v1.a2agw.query import post_query_and_wait, wait_for_query

MODULE = "ark_api.api.v1.a2agw.query"


def query_object(phase, **status):
    return {"metadata": {"name": "q", "resourceVersion": "1"}, "status": {"phase": phase, **status}}


def fake_watch(*items):
    async def watch(query_name, namespace, impersonation):
        for item in items:
            yield item
    return MagicMock(side_effect=watch)


class TestWaitForQuery(unittest.IsolatedAsyncioTestCase):

    async def test_returns_the_response_once_done(self):
        watch = fake_watch(query_object("running"), query_object("done", response={"content": "hello"}))
        with patch(f"{MODULE}.watch_query", watch):
            self.assertEqual(await wait_for_query("ns", "q"), "hello")
        watch.assert_called_once_with("q", "ns", None)

    async def test_raises_the_query_error(self):
        watch = fake_watch(query_object("error", message="executor crashed"))
        with patch(f"{MODULE}.watch_query", watch), self.assertRaises(Exception) as ctx:
            await wait_for_query("ns", "q")
        self.assertEqual(str(ctx.exception), "Query error: executor crashed")

    async def test_stops_on_a_canceled_query(self):
        with patch(f"{MODULE}.watch_query", fake_watch(query_object("canceled"))), self.assertRaises(Exception) as ctx:
            await wait_for_query("ns", "q")
        self.assertEqual(str(ctx.exception), "Query canceled")

    async def test_reports_a_done_query_without_a_response(self):
        with patch(f"{MODULE}.watch_query", fake_watch(query_object("done"))):
            self.assertEqual(await wait_for_query("ns", "q"), "Query completed but no response available")

    async def test_raises_when_the_watch_ends_before_a_terminal_phase(self):
        with patch(f"{MODULE}.watch_query", fake_watch(query_object("running"))), self.assertRaises(Exception) as ctx:
            await wait_for_query("ns", "q")
        self.assertEqual(str(ctx.exception), "Query q stopped without reaching a terminal phase")


class TestPostQueryAndWait(unittest.IsolatedAsyncioTestCase):

    async def test_cancels_the_query_when_the_wait_is_canceled(self):
        started = asyncio.Event()

        async def hang(*args, **kwargs):
            started.set()
            await asyncio.Event().wait()

        with patch(f"{MODULE}.post_query", AsyncMock(return_value="q")), \
                patch(f"{MODULE}.wait_for_query", hang), \
                patch(f"{MODULE}.cancel_query", AsyncMock()) as cancel_query:
            task = asyncio.create_task(post_query_and_wait("ns", "agent", "a", "hi", timeout=30))
            await started.wait()
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task

        cancel_query.assert_awaited_once_with("ns", "q", impersonation=None)

    async def test_still_propagates_the_cancel_when_canceling_the_query_fails(self):
        started = asyncio.Event()

        async def hang(*args, **kwargs):
            started.set()
            await asyncio.Event().wait()

        with patch(f"{MODULE}.post_query", AsyncMock(return_value="q")), \
                patch(f"{MODULE}.wait_for_query", hang), \
                patch(f"{MODULE}.cancel_query", AsyncMock(side_effect=RuntimeError("api down"))) as cancel_query, \
                self.assertLogs(MODULE, level="WARNING") as logs:
            task = asyncio.create_task(post_query_and_wait("ns", "agent", "a", "hi", timeout=30))
            await started.wait()
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task

        cancel_query.assert_awaited_once()
        self.assertIn("Could not cancel query q: api down", logs.output[0])

    async def test_cancel_query_sets_spec_cancel(self):
        ark = MagicMock()
        ark.queries.a_patch = AsyncMock()
        ctx = MagicMock()
        ctx.__aenter__ = AsyncMock(return_value=ark)
        ctx.__aexit__ = AsyncMock(return_value=False)
        with patch(f"{MODULE}.with_ark_client", return_value=ctx):
            await query_module.cancel_query("ns", "q")
        ark.queries.a_patch.assert_awaited_once_with("q", {"spec": {"cancel": True}})


class TestExecutorCancelAndTimeout(unittest.IsolatedAsyncioTestCase):

    def _context(self):
        return SimpleNamespace(task_id="t-1", context_id="c-1", message=SimpleNamespace(parts=[Part(text="hi")]))

    def _executor(self, timeout):
        executor = ARKAgentExecutor(target_name="agent-x", namespace="default", timeout=timeout)
        self.query_canceled = asyncio.Event()
        self.query_started = asyncio.Event()

        async def hang(_message):
            self.query_started.set()
            try:
                await asyncio.Event().wait()
            except asyncio.CancelledError:
                self.query_canceled.set()
                raise

        executor._process_query = hang
        return executor

    def _states(self, event_queue):
        return [
            call.args[0].status.state
            for call in event_queue.enqueue_event.await_args_list
            if hasattr(call.args[0], "status")
        ]

    async def test_cancel_stops_the_running_query(self):
        executor = self._executor(timeout=30)
        event_queue = SimpleNamespace(enqueue_event=AsyncMock())
        execution = asyncio.create_task(executor.execute(self._context(), event_queue))
        await self.query_started.wait()

        await executor.cancel(self._context(), event_queue)
        await asyncio.wait_for(execution, timeout=1)

        self.assertTrue(self.query_canceled.is_set())
        self.assertEqual(self._states(event_queue), [TaskState.TASK_STATE_WORKING, TaskState.TASK_STATE_CANCELED])
        self.assertEqual(executor.active_coroutines, {})

    async def test_timeout_fails_the_task_and_stops_the_query(self):
        executor = self._executor(timeout=0.05)
        event_queue = SimpleNamespace(enqueue_event=AsyncMock())

        await executor.execute(self._context(), event_queue)

        self.assertTrue(self.query_canceled.is_set())
        self.assertEqual(self._states(event_queue), [TaskState.TASK_STATE_WORKING, TaskState.TASK_STATE_FAILED])

    async def test_canceling_the_execution_itself_propagates(self):
        executor = self._executor(timeout=30)
        event_queue = SimpleNamespace(enqueue_event=AsyncMock())
        execution = asyncio.create_task(executor.execute(self._context(), event_queue))
        await self.query_started.wait()

        execution.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await execution

        self.assertTrue(self.query_canceled.is_set())
        self.assertEqual(self._states(event_queue), [TaskState.TASK_STATE_WORKING])
        self.assertEqual(executor.active_coroutines, {})


if __name__ == "__main__":
    unittest.main()
