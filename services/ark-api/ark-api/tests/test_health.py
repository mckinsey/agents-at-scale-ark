"""Tests for health check endpoints."""
import asyncio
import os
import unittest
from unittest.mock import patch, AsyncMock
from fastapi.testclient import TestClient
from kubernetes_asyncio.client.rest import ApiException

# Set environment variable to skip authentication before importing the app
os.environ["AUTH_MODE"] = "open"

from ark_api.services.readiness import ReadinessMonitor, readiness_monitor, start_readiness_monitor


class TestHealthEndpoints(unittest.TestCase):
    """Test cases for health check endpoints."""

    def setUp(self):
        """Set up test client."""
        from ark_api.main import app
        self.client = TestClient(app)
        self.original_ready = readiness_monitor.ready

    def tearDown(self):
        readiness_monitor.ready = self.original_ready

    def test_health_check_success(self):
        """Test successful health check."""
        response = self.client.get("/health")

        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertEqual(data["status"], "healthy")
        self.assertEqual(data["service"], "ark-api")

    @patch('ark_api.services.readiness.create_api_client')
    def test_readiness_reports_ready_without_calling_kubernetes(self, mock_api_client):
        readiness_monitor.ready = True

        response = self.client.get("/ready")

        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertEqual(data["status"], "ready")
        self.assertEqual(data["service"], "ark-api")
        mock_api_client.assert_not_called()

    def test_readiness_reports_not_ready(self):
        readiness_monitor.ready = False

        response = self.client.get("/ready")

        self.assertEqual(response.status_code, 503)
        data = response.json()
        self.assertEqual(data["status"], "not ready")
        self.assertEqual(data["service"], "ark-api")
        self.assertEqual(data["error"], "Kubernetes API is not reachable.")


@patch('ark_api.services.readiness.client.VersionApi')
@patch('ark_api.services.readiness.create_api_client')
class TestReadinessMonitor(unittest.IsolatedAsyncioTestCase):
    """Test cases for the background Kubernetes connectivity check."""

    def _set_results(self, mock_api_client, mock_version_api, results):
        mock_api_client.return_value.__aenter__.return_value = AsyncMock()
        mock_version_api.return_value.get_code = AsyncMock(side_effect=results)

    async def test_not_ready_until_first_successful_check(self, mock_api_client, mock_version_api):
        self._set_results(mock_api_client, mock_version_api, [Exception("Connection refused"), {"git_version": "v1.30.0"}])
        monitor = ReadinessMonitor(failure_threshold=3)

        self.assertFalse(monitor.ready)
        await monitor.check()
        self.assertFalse(monitor.ready)
        await monitor.check()
        self.assertTrue(monitor.ready)

    async def test_stays_ready_below_failure_threshold(self, mock_api_client, mock_version_api):
        error = ApiException(status=503, reason="Service Unavailable")
        self._set_results(mock_api_client, mock_version_api, [{"git_version": "v1.30.0"}, error, error])
        monitor = ReadinessMonitor(failure_threshold=3)

        for _ in range(3):
            await monitor.check()

        self.assertTrue(monitor.ready)
        self.assertEqual(monitor.consecutive_failures, 2)

    async def test_not_ready_at_failure_threshold(self, mock_api_client, mock_version_api):
        error = Exception("Connection refused")
        self._set_results(mock_api_client, mock_version_api, [{"git_version": "v1.30.0"}, error, error, error])
        monitor = ReadinessMonitor(failure_threshold=3)

        for _ in range(4):
            await monitor.check()

        self.assertFalse(monitor.ready)

    async def test_success_resets_failure_count(self, mock_api_client, mock_version_api):
        error = Exception("Connection refused")
        ok = {"git_version": "v1.30.0"}
        self._set_results(mock_api_client, mock_version_api, [ok, error, error, ok, error, error])
        monitor = ReadinessMonitor(failure_threshold=3)

        for _ in range(6):
            await monitor.check()

        self.assertTrue(monitor.ready)
        self.assertEqual(monitor.consecutive_failures, 2)

    async def test_check_times_out(self, mock_api_client, mock_version_api):
        async def hang():
            await asyncio.sleep(10)

        mock_api_client.return_value.__aenter__.return_value = AsyncMock()
        mock_version_api.return_value.get_code = hang
        monitor = ReadinessMonitor(failure_threshold=1)

        with patch('ark_api.services.readiness.CHECK_TIMEOUT_SECONDS', 0.01):
            await monitor.check()

        self.assertFalse(monitor.ready)
        self.assertEqual(monitor.consecutive_failures, 1)


class TestStartReadinessMonitor(unittest.IsolatedAsyncioTestCase):
    """Test cases for readiness monitor configuration."""

    async def asyncTearDown(self):
        readiness_monitor.failure_threshold = 3

    @patch('ark_api.services.readiness.ReadinessMonitor.run', new_callable=AsyncMock)
    async def test_reads_configuration_from_env(self, mock_run):
        env = {
            "ARK_API_READINESS_CHECK_INTERVAL_SECONDS": "7",
            "ARK_API_READINESS_FAILURE_THRESHOLD": "5",
        }
        with patch.dict(os.environ, env):
            task = start_readiness_monitor()
            await task

        mock_run.assert_awaited_once_with(7)
        self.assertEqual(readiness_monitor.failure_threshold, 5)

    async def test_rejects_invalid_configuration(self):
        for name, value in [
            ("ARK_API_READINESS_CHECK_INTERVAL_SECONDS", "0"),
            ("ARK_API_READINESS_CHECK_INTERVAL_SECONDS", "ten"),
            ("ARK_API_READINESS_FAILURE_THRESHOLD", "-1"),
        ]:
            with self.subTest(name=name, value=value), patch.dict(os.environ, {name: value}):
                with self.assertRaises(ValueError):
                    start_readiness_monitor()


if __name__ == '__main__':
    unittest.main()
