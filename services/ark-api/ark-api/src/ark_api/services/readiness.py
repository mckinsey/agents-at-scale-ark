"""Background Kubernetes connectivity check backing the readiness probe."""
import asyncio
import logging
import os

from kubernetes_asyncio import client
from ark_sdk.k8s import create_api_client

logger = logging.getLogger(__name__)

DEFAULT_CHECK_INTERVAL_SECONDS = 10
CHECK_TIMEOUT_SECONDS = 5


def _positive_int_env(name: str, default: int) -> int:
    value = os.getenv(name, str(default))
    try:
        parsed = int(value)
    except ValueError:
        raise ValueError(f"{name} must be a whole number, got {value!r}") from None
    if parsed <= 0:
        raise ValueError(f"{name} must be greater than 0, got {parsed}")
    return parsed


class ReadinessMonitor:
    def __init__(self):
        self.ready = False
        self.checked = False

    async def check(self) -> None:
        try:
            async with create_api_client() as api:
                await asyncio.wait_for(client.VersionApi(api).get_code(), timeout=CHECK_TIMEOUT_SECONDS)
        except Exception as e:
            if self.ready:
                logger.error(f"Kubernetes API unreachable; marking ark-api not ready: {e!r}")
            else:
                logger.warning(f"Kubernetes connectivity check failed: {e!r}")
            self.ready = False
        else:
            if not self.ready:
                logger.info("Kubernetes API reachable; marking ark-api ready")
            self.ready = True
        self.checked = True

    async def run(self, interval_seconds: int) -> None:
        while True:
            await self.check()
            await asyncio.sleep(interval_seconds)


readiness_monitor = ReadinessMonitor()


def start_readiness_monitor() -> asyncio.Task:
    interval_seconds = _positive_int_env(
        "ARK_API_READINESS_CHECK_INTERVAL_SECONDS", DEFAULT_CHECK_INTERVAL_SECONDS
    )
    logger.info(f"Readiness monitor started: interval {interval_seconds}s")
    return asyncio.create_task(readiness_monitor.run(interval_seconds))
