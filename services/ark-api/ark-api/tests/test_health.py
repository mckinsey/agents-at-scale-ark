"""Tests for health check endpoints."""
import asyncio
import os
import unittest
from unittest.mock import patch, AsyncMock, MagicMock
from fastapi import FastAPI
from fastapi.testclient import TestClient
from kubernetes_asyncio.client.rest import ApiException

# Set environment variable to skip authentication before importing the app
os.environ["AUTH_MODE"] = "open"

from ark_api.services.readiness import ReadinessMonitor, readiness_monitor, start_readiness_monitor

OK = {"git_version": "v1.30.0"}


class TestHealthEndpoints(unittest.TestCase):
    """Test cases for health check endpoints."""

    def setUp(self):
        """Set up test client."""
        from ark_api.main import app
        self.client = TestClient(app)
        self.original_state = (readiness_monitor.ready, readiness_monitor.checked)

    def tearDown(self):
        readiness_monitor.ready, readiness_monitor.checked = self.original_state

    def _set_state(self, ready, checked):
        readiness_monitor.ready = ready
        readiness_monitor.checked = checked

    def test_health_check_success(self):
        """Test successful health check."""
        response = self.client.get("/health")

        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertEqual(data["status"], "healthy")
        self.assertEqual(data["service"], "ark-api")

    @patch('ark_api.services.readiness.create_api_client')
    def test_readiness_reports_ready_without_calling_kubernetes(self, mock_api_client):
        self._set_state(ready=True, checked=True)

        response = self.client.get("/ready")

        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertEqual(data["status"], "ready")
        self.assertEqual(data["service"], "ark-api")
        mock_api_client.assert_not_called()

    def test_readiness_reports_not_ready_after_failed_check(self):
        self._set_state(ready=False, checked=True)

        response = self.client.get("/ready")

        self.assertEqual(response.status_code, 503)
        data = response.json()
        self.assertEqual(data["status"], "not ready")
        self.assertEqual(data["service"], "ark-api")
        self.assertEqual(data["error"], "Kubernetes API is not reachable.")

    def test_readiness_reports_not_ready_before_first_check(self):
        self._set_state(ready=False, checked=False)

        response = self.client.get("/ready")

        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json()["error"], "Kubernetes API has not been checked yet.")


@patch('ark_api.services.readiness.client.VersionApi')
@patch('ark_api.services.readiness.create_api_client')
class TestReadinessMonitor(unittest.IsolatedAsyncioTestCase):
    """Test cases for the background Kubernetes connectivity check."""

    def _set_results(self, mock_api_client, mock_version_api, results):
        mock_api_client.return_value.__aenter__.return_value = AsyncMock()
        mock_version_api.return_value.get_code = AsyncMock(side_effect=results)

    async def test_not_ready_until_first_successful_check(self, mock_api_client, mock_version_api):
        self._set_results(mock_api_client, mock_version_api, [Exception("Connection refused"), OK])
        monitor = ReadinessMonitor()

        self.assertFalse(monitor.ready)
        self.assertFalse(monitor.checked)
        await monitor.check()
        self.assertFalse(monitor.ready)
        self.assertTrue(monitor.checked)
        await monitor.check()
        self.assertTrue(monitor.ready)

    async def test_failed_check_marks_not_ready(self, mock_api_client, mock_version_api):
        self._set_results(mock_api_client, mock_version_api, [OK, ApiException(status=503, reason="Service Unavailable")])
        monitor = ReadinessMonitor()

        await monitor.check()
        self.assertTrue(monitor.ready)
        await monitor.check()
        self.assertFalse(monitor.ready)

    async def test_recovers_after_successful_check(self, mock_api_client, mock_version_api):
        self._set_results(mock_api_client, mock_version_api, [OK, Exception("Connection refused"), OK])
        monitor = ReadinessMonitor()

        for _ in range(3):
            await monitor.check()

        self.assertTrue(monitor.ready)

    async def test_check_times_out(self, mock_api_client, mock_version_api):
        async def hang():
            await asyncio.sleep(10)

        mock_api_client.return_value.__aenter__.return_value = AsyncMock()
        mock_version_api.return_value.get_code = hang
        monitor = ReadinessMonitor()

        with patch('ark_api.services.readiness.CHECK_TIMEOUT_SECONDS', 0.01):
            await monitor.check()

        self.assertFalse(monitor.ready)
        self.assertTrue(monitor.checked)

    async def test_run_checks_repeatedly_until_cancelled(self, mock_api_client, mock_version_api):
        monitor = ReadinessMonitor()
        monitor.check = AsyncMock(side_effect=[None, None, asyncio.CancelledError()])

        with self.assertRaises(asyncio.CancelledError):
            await monitor.run(interval_seconds=0)

        self.assertEqual(monitor.check.await_count, 3)


class TestStartReadinessMonitor(unittest.IsolatedAsyncioTestCase):
    """Test cases for readiness monitor configuration."""

    @patch('ark_api.services.readiness.ReadinessMonitor.run', new_callable=AsyncMock)
    async def test_reads_interval_from_env(self, mock_run):
        with patch.dict(os.environ, {"ARK_API_READINESS_CHECK_INTERVAL_SECONDS": "7"}):
            await start_readiness_monitor()

        mock_run.assert_awaited_once_with(7)

    async def test_rejects_invalid_interval(self):
        for value in ["0", "-1", "ten"]:
            with self.subTest(value=value), patch.dict(os.environ, {"ARK_API_READINESS_CHECK_INTERVAL_SECONDS": value}):
                with self.assertRaises(ValueError):
                    start_readiness_monitor()


class TestLifespanReadinessTask(unittest.IsolatedAsyncioTestCase):
    """The lifespan starts the readiness monitor and stops it on shutdown."""

    async def test_shutdown_cancels_readiness_task_even_if_a2a_shutdown_fails(self):
        from ark_api.main import lifespan

        tasks = []

        def start():
            tasks.append(asyncio.create_task(asyncio.Event().wait()))
            return tasks[0]

        a2a_manager = MagicMock()
        a2a_manager.initialize = AsyncMock()
        a2a_manager.shutdown = AsyncMock(side_effect=RuntimeError("A2A shutdown failed"))

        with patch('ark_api.main.setup_telemetry'), \
                patch('ark_api.main.init_k8s', new_callable=AsyncMock), \
                patch('ark_api.main.start_api_key_reaper', return_value=None), \
                patch('ark_api.main.get_a2a_manager', return_value=a2a_manager), \
                patch('ark_api.main.start_readiness_monitor', side_effect=start):
            with self.assertRaises(RuntimeError):
                async with lifespan(FastAPI()):
                    self.assertFalse(tasks[0].done())

        self.assertTrue(tasks[0].cancelled())


if __name__ == '__main__':
    unittest.main()
