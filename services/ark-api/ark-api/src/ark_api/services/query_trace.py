"""Message trace of a Query, read from the broker when stored there and from the Query status otherwise."""
import json
import logging
import os
import re
from typing import Any, Dict, List, Optional, Tuple

import httpx
from kubernetes_asyncio import client
from kubernetes_asyncio.client.rest import ApiException
from ark_sdk.k8s import create_api_client

from ..models.queries import QueryTraceResponse
from ..utils.url_validation import build_safe_url

logger = logging.getLogger(__name__)

BROKER_TRACE_TIMEOUT_SECONDS = float(os.getenv("BROKER_TRACE_TIMEOUT_SECONDS", "10"))
BROKER_MEMORY_NAME = "default"
BROKER_CONFIG_MAP_NAME = "ark-config-broker"
DNS_LABEL = re.compile(r"^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$")
PORT = re.compile(r"^[0-9]{1,5}$")
CONDITION_TRACE_STORED = "TraceStored"
CONDITION_RESPONSE_TRUNCATED = "ResponseTruncated"
TRACE_STORED_DURABLY = "Stored"


def condition_is_true(status: Dict[str, Any], condition_type: str) -> bool:
    return any(
        condition.get("type") == condition_type and condition.get("status") == "True"
        for condition in status.get("conditions") or []
    )


def raw_holds_only_the_answer(status: Dict[str, Any]) -> bool:
    return any(
        condition.get("type") == CONDITION_TRACE_STORED
        and condition.get("status") == "True"
        and condition.get("reason") == TRACE_STORED_DURABLY
        for condition in status.get("conditions") or []
    )


def trace_from_status(status: Dict[str, Any]) -> Tuple[List[Any], bool]:
    response = status.get("response") or {}
    raw = response.get("raw") or ""
    try:
        messages = json.loads(raw) if raw else None
    except json.JSONDecodeError:
        messages = None
    if isinstance(messages, list):
        shortened = condition_is_true(status, CONDITION_RESPONSE_TRUNCATED) or raw_holds_only_the_answer(status)
        return messages, not shortened
    content = response.get("content")
    if content:
        return [{"role": "assistant", "content": content}], False
    return [], False


def parse_service_ref(data: str) -> Dict[str, str]:
    ref = {}
    for line in data.strip().splitlines():
        key, separator, value = line.partition(":")
        if separator:
            ref[key.strip()] = value.strip().strip('"')
    return ref


def broker_endpoint_from_config_map(data: Dict[str, str], namespace: str) -> Optional[str]:
    if data.get("enabled") != "true":
        return None
    ref = parse_service_ref(data.get("serviceRef") or "")
    name = ref.get("name", "")
    service_namespace = ref.get("namespace") or namespace
    port = {"": "80", "http": "80", "https": "443"}.get(ref.get("port", ""), ref.get("port", ""))
    if not DNS_LABEL.match(name) or not DNS_LABEL.match(service_namespace) or not PORT.match(port):
        return None
    return f"http://{name}.{service_namespace}.svc.cluster.local:{port}"


async def configured_broker_address(namespace: str) -> Optional[str]:
    try:
        async with create_api_client() as api:
            config_map = await client.CoreV1Api(api).read_namespaced_config_map(BROKER_CONFIG_MAP_NAME, namespace)
    except ApiException as e:
        if e.status != 404:
            logger.warning(f"Cannot read the broker ConfigMap: {e.status}")
        return None
    except Exception as e:
        logger.warning(f"Cannot read the broker ConfigMap: {type(e).__name__}")
        return None
    return broker_endpoint_from_config_map(config_map.data or {}, namespace)


async def memory_broker_address(ark_client) -> Optional[str]:
    try:
        memory = (await ark_client.memories.a_get(BROKER_MEMORY_NAME)).to_dict()
    except Exception:
        return None
    address = (memory.get("status") or {}).get("lastResolvedAddress")
    return address.rstrip("/") if address else None


async def broker_address(ark_client, namespace: str) -> Optional[str]:
    return await configured_broker_address(namespace) or await memory_broker_address(ark_client)


async def read_broker_trace(ark_client, namespace: str, query_uid: str) -> Optional[Dict[str, Any]]:
    try:
        address = await broker_address(ark_client, namespace)
        if not address:
            return None
        async with httpx.AsyncClient(timeout=BROKER_TRACE_TIMEOUT_SECONDS) as http:
            response = await http.get(build_safe_url(address, "query-traces", query_uid))
        if response.status_code != 200:
            logger.warning(f"Broker answered {response.status_code} for a query trace")
            return None
        trace = response.json()
        return trace if isinstance(trace.get("messages"), list) else None
    except Exception as e:
        logger.warning(f"Failed to read a query trace from the broker: {type(e).__name__}")
        return None


async def read_query_trace(ark_client, query: Dict[str, Any]) -> QueryTraceResponse:
    metadata = query["metadata"]
    status = query.get("status") or {}
    uid = metadata.get("uid")

    if uid and condition_is_true(status, CONDITION_TRACE_STORED):
        trace = await read_broker_trace(ark_client, metadata["namespace"], uid)
        if trace is not None:
            return QueryTraceResponse(
                name=metadata["name"],
                namespace=metadata["namespace"],
                source="broker",
                complete=True,
                messages=trace["messages"],
                storedAt=trace.get("stored_at"),
            )

    messages, complete = trace_from_status(status)
    return QueryTraceResponse(
        name=metadata["name"],
        namespace=metadata["namespace"],
        source="status",
        complete=complete,
        messages=messages,
    )
