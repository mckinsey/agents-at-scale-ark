from __future__ import annotations

import json
import math
from typing import Any

JSON_SCHEMA_TYPES = frozenset(
    {"string", "number", "integer", "boolean", "object", "array", "null"}
)
SUBSCHEMA_KEYWORDS = ("items", "additionalProperties", "not")
SUBSCHEMA_LIST_KEYWORDS = ("anyOf", "allOf", "oneOf", "prefixItems")
SUBSCHEMA_MAP_KEYWORDS = ("properties", "$defs", "definitions")
MAX_NESTING_DEPTH = 100

EMPTY_MESSAGE = "The schema must not be empty."
INVALID_JSON_MESSAGE = "Enter valid JSON."
NOT_OBJECT_MESSAGE = "The schema must be a JSON object."
ROOT_TYPE_MESSAGE = 'The root schema must have "type": "object".'
TOO_DEEP_MESSAGE = (
    f"The schema must not nest subschemas more than {MAX_NESTING_DEPTH} levels deep."
)


def _reject_constant(name: str) -> Any:
    raise ValueError(f"Invalid JSON constant: {name}")


def _parse_finite_float(text: str) -> float:
    number = float(text)
    if not math.isfinite(number):
        raise ValueError(f"Number out of range: {text}")
    return number


def _find_type_error(schema_type: Any, path: str) -> str | None:
    types = schema_type if isinstance(schema_type, list) else [schema_type]
    for entry in types:
        if not isinstance(entry, str) or entry not in JSON_SCHEMA_TYPES:
            return f"Unknown type {json.dumps(entry)} at {path}."
    return None


def _find_list_error(schema: dict[str, Any], path: str, depth: int) -> str | None:
    for keyword in SUBSCHEMA_LIST_KEYWORDS:
        if keyword not in schema:
            continue
        entries = schema[keyword]
        if not isinstance(entries, list):
            return f'"{keyword}" at {path} must be an array.'
        for index, entry in enumerate(entries):
            error = _find_subschema_error(
                entry, f"{path}.{keyword}[{index}]", depth + 1
            )
            if error:
                return error
    return None


def _find_map_error(schema: dict[str, Any], path: str, depth: int) -> str | None:
    for keyword in SUBSCHEMA_MAP_KEYWORDS:
        if keyword not in schema:
            continue
        entries = schema[keyword]
        if not isinstance(entries, dict):
            return f'"{keyword}" at {path} must be an object.'
        for name, entry in entries.items():
            error = _find_subschema_error(entry, f"{path}.{keyword}.{name}", depth + 1)
            if error:
                return error
    return None


def _find_subschema_error(schema: Any, path: str, depth: int) -> str | None:
    if depth > MAX_NESTING_DEPTH:
        return TOO_DEEP_MESSAGE
    if isinstance(schema, bool):
        return None
    if not isinstance(schema, dict):
        return f"The schema at {path} must be a JSON object."
    if "type" in schema:
        error = _find_type_error(schema["type"], path)
        if error:
            return error
    for keyword in SUBSCHEMA_KEYWORDS:
        if keyword in schema:
            error = _find_subschema_error(
                schema[keyword], f"{path}.{keyword}", depth + 1
            )
            if error:
                return error
    return _find_list_error(schema, path, depth) or _find_map_error(schema, path, depth)


def validate_output_schema(value: str) -> str | None:
    """Return an error message when value is not a usable output schema, else None.

    Mirrors the dashboard check: valid JSON, an object root with "type": "object",
    no more than MAX_NESTING_DEPTH levels of nested subschemas, and known "type"
    values at every depth. Not a full JSON Schema validation.
    """
    if not value.strip():
        return EMPTY_MESSAGE
    try:
        parsed = json.loads(
            value,
            parse_constant=_reject_constant,
            parse_float=_parse_finite_float,
        )
    except RecursionError:
        return TOO_DEEP_MESSAGE
    except ValueError:
        return INVALID_JSON_MESSAGE
    if not isinstance(parsed, dict):
        return NOT_OBJECT_MESSAGE
    if parsed.get("type") != "object":
        return ROOT_TYPE_MESSAGE
    return _find_subschema_error(parsed, "root", 1)
