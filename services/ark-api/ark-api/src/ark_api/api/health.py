"""Health check endpoints."""
import logging

from fastapi import APIRouter, Response, status

from ..models.health import HealthResponse, ReadinessResponse
from ..services.readiness import readiness_monitor

logger = logging.getLogger(__name__)

router = APIRouter(tags=["health"])


@router.get("/health", response_model=HealthResponse)
async def health_check() -> HealthResponse:
    """
    This endpoint always returns a healthy status if the service is running.

    Returns: HealthResponse: Basic health status of the service
    """
    return HealthResponse(status="healthy", service="ark-api")


@router.get(
    "/ready",
    response_model=ReadinessResponse,
    responses={status.HTTP_503_SERVICE_UNAVAILABLE: {"model": ReadinessResponse}},
)
async def readiness_check(response: Response) -> ReadinessResponse:
    """
    Reports the result of the background Kubernetes connectivity check
    without calling Kubernetes, so the probe stays fast under load.

    Returns HTTP 200 once the Kubernetes API has been reached and HTTP 503
    before the first successful check or after the configured number of
    consecutive failures, so a Kubernetes readiness probe can gate traffic.

    Returns: ReadinessResponse: Readiness status with Kubernetes connectivity check
    """
    if readiness_monitor.ready:
        return ReadinessResponse(status="ready", service="ark-api")
    response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
    return ReadinessResponse(status="not ready", service="ark-api", error="Kubernetes API is not reachable.")
