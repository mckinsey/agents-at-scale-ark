import unittest

from ark_api.utils.output_schema import (
    EMPTY_MESSAGE,
    INVALID_JSON_MESSAGE,
    MAX_NESTING_DEPTH,
    NOT_OBJECT_MESSAGE,
    ROOT_TYPE_MESSAGE,
    TOO_DEEP_MESSAGE,
    validate_output_schema,
)


class TestValidateOutputSchema(unittest.TestCase):
    def test_accepts_object_schema(self):
        schema = """{
            "type": "object",
            "properties": {
                "name": {"type": "string"},
                "tags": {"type": "array", "items": {"type": ["string", "null"]}},
                "meta": {"anyOf": [{"type": "integer"}, true]}
            },
            "additionalProperties": false,
            "$defs": {"id": {"type": "number"}}
        }"""
        self.assertIsNone(validate_output_schema(schema))

    def test_rejects_empty(self):
        for value in ("", "   "):
            with self.subTest(value=value):
                self.assertEqual(validate_output_schema(value), EMPTY_MESSAGE)

    def test_rejects_invalid_json(self):
        self.assertEqual(validate_output_schema("{not json"), INVALID_JSON_MESSAGE)

    def test_rejects_non_standard_constants(self):
        for constant in ("NaN", "Infinity", "-Infinity"):
            with self.subTest(constant=constant):
                value = '{"type": "object", "default": ' + constant + "}"
                self.assertEqual(validate_output_schema(value), INVALID_JSON_MESSAGE)

    def test_rejects_overflowing_numbers(self):
        for number in ("1e400", "-1e400"):
            with self.subTest(number=number):
                value = '{"type": "object", "default": ' + number + "}"
                self.assertEqual(validate_output_schema(value), INVALID_JSON_MESSAGE)

    def test_accepts_finite_floats(self):
        value = '{"type": "object", "properties": {"a": {"type": "number", "maximum": 1.5e10}}}'
        self.assertIsNone(validate_output_schema(value))

    def test_rejects_non_object(self):
        for value in ("[]", '"text"', "1", "null"):
            with self.subTest(value=value):
                self.assertEqual(validate_output_schema(value), NOT_OBJECT_MESSAGE)

    def test_rejects_root_without_object_type(self):
        for value in ("{}", '{"type": "string"}', '{"type": "strng"}'):
            with self.subTest(value=value):
                self.assertEqual(validate_output_schema(value), ROOT_TYPE_MESSAGE)

    def test_rejects_unknown_nested_type(self):
        error = validate_output_schema(
            '{"type": "object", "properties": {"a": {"type": "strng"}}}'
        )
        self.assertEqual(error, 'Unknown type "strng" at root.properties.a.')

    def test_rejects_unknown_type_in_list(self):
        error = validate_output_schema(
            '{"type": "object", "properties": {"a": {"oneOf": [{"type": 1}]}}}'
        )
        self.assertEqual(error, "Unknown type 1 at root.properties.a.oneOf[0].")

    def test_rejects_non_object_subschema(self):
        error = validate_output_schema('{"type": "object", "items": "string"}')
        self.assertEqual(error, "The schema at root.items must be a JSON object.")

    def test_rejects_malformed_keyword_containers(self):
        cases = {
            '{"type": "object", "anyOf": {}}': '"anyOf" at root must be an array.',
            '{"type": "object", "properties": []}': '"properties" at root must be an object.',
        }
        for value, expected in cases.items():
            with self.subTest(value=value):
                self.assertEqual(validate_output_schema(value), expected)

    def test_accepts_schema_at_depth_limit(self):
        self.assertIsNone(validate_output_schema(_nested_properties(MAX_NESTING_DEPTH)))

    def test_rejects_schema_past_depth_limit(self):
        self.assertEqual(
            validate_output_schema(_nested_properties(MAX_NESTING_DEPTH + 1)),
            TOO_DEEP_MESSAGE,
        )

    def test_counts_items_levels_like_properties_levels(self):
        self.assertIsNone(validate_output_schema(_nested_items(MAX_NESTING_DEPTH)))
        self.assertEqual(
            validate_output_schema(_nested_items(MAX_NESTING_DEPTH + 1)),
            TOO_DEEP_MESSAGE,
        )

    def test_rejects_schema_too_deep_to_parse(self):
        self.assertEqual(
            validate_output_schema(_nested_properties(1500)), TOO_DEEP_MESSAGE
        )

    def test_rejects_malformed_deep_json_as_invalid(self):
        value = _nested_properties(MAX_NESTING_DEPTH + 1)[:-1]
        self.assertEqual(validate_output_schema(value), INVALID_JSON_MESSAGE)

    def test_ignores_depth_of_non_schema_values(self):
        value = '{"type": "object", "default": ' + "[" * 200 + "]" * 200 + "}"
        self.assertIsNone(validate_output_schema(value))


def _nested_properties(levels: int) -> str:
    inner = levels - 1
    return (
        '{"type":"object","properties":{"a":' * inner
        + '{"type":"string"}'
        + "}}" * inner
    )


def _nested_items(levels: int) -> str:
    inner = levels - 2
    return (
        '{"type":"object","properties":{"a":'
        + '{"type":"array","items":' * inner
        + '{"type":"string"}'
        + "}" * inner
        + "}}"
    )
