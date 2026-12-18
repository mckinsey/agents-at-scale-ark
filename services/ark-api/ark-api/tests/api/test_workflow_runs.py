import os
import unittest
from unittest.mock import AsyncMock, Mock, patch

import httpx
from fastapi.testclient import TestClient
from kubernetes_asyncio.client.rest import ApiException

os.environ["AUTH_MODE"] = "open"

RUN_PATH = "/v1/resources/apis/argoproj.io/v1alpha1/namespaces/default/workflows/wf/run"
ARGO_URL = "http://argo-server.test:2746"
REAL_ASYNC_CLIENT = httpx.AsyncClient
ARCHIVE_PATH = "/artifact-files/default/workflows/wf/wf-123/outputs/main-logs"


def workflow_with_steps(count):
    run = workflow()
    run["status"]["nodes"] = {
        f"step-{i}": {
            "name": f"wf[0].s{i}",
            "displayName": f"s{i}",
            "type": "Pod",
            "phase": "Succeeded",
            "startedAt": f"2026-11-18T10:00:0{i}Z",
            "finishedAt": "2026-11-18T10:00:30Z",
        }
        for i in range(count)
    }
    return run


def access_review(allowed):
    auth_api = Mock()
    auth_api.create_self_subject_access_review = AsyncMock(return_value=Mock(status=Mock(allowed=allowed)))
    return auth_api


def argo_returning(calls, status_code=200, text="archived line\n"):
    def handler(request):
        calls.append(request.url.path)
        return httpx.Response(status_code, text=text)

    def factory(**kwargs):
        return REAL_ASYNC_CLIENT(transport=httpx.MockTransport(handler), **kwargs)

    return factory


def workflow():
    return {
        "metadata": {"name": "wf", "namespace": "default", "uid": "uid-1"},
        "status": {
            "phase": "Succeeded",
            "startedAt": "2026-11-18T10:00:00Z",
            "finishedAt": "2026-11-18T10:01:00Z",
            "nodes": {
                "wf": {
                    "name": "wf",
                    "displayName": "wf",
                    "type": "Steps",
                    "phase": "Succeeded",
                    "startedAt": "2026-11-18T10:00:00Z",
                    "finishedAt": "2026-11-18T10:01:00Z",
                    "children": ["wf-123"],
                },
                "wf-123": {
                    "name": "wf[0].ask",
                    "displayName": "ask",
                    "templateName": "query",
                    "type": "Pod",
                    "phase": "Succeeded",
                    "startedAt": "2026-11-18T10:00:05Z",
                    "finishedAt": "2026-11-18T10:00:30Z",
                    "boundaryID": "wf",
                    "message": "token=abc123",
                    "inputs": {"parameters": [
                        {"name": "input", "value": "hello"},
                        {"name": "api_key", "value": "sk-live-xyz"},
                    ]},
                    "outputs": {"parameters": [{"name": "response", "value": "password=hunter2"}], "exitCode": "0"},
                },
            },
        },
    }


def pod(name="wf-query-123", node_id="wf-123"):
    metadata = Mock(annotations={
        "workflows.argoproj.io/node-id": node_id,
        "workflows.argoproj.io/trace-id": "4bf92f3577b34da6a3ce929d0e0e4736",
        "workflows.argoproj.io/span-id": "00f067aa0ba902b7",
    })
    metadata.name = name
    return Mock(metadata=metadata)


@patch("ark_api.api.v1.client_utils.create_api_client")
class TestGetWorkflowRun(unittest.TestCase):
    def setUp(self):
        from ark_api.main import app
        self.client = TestClient(app)

    def _dynamic_client(self, mock_dyn, workflow_dict=None, error=None):
        dynamic_client = AsyncMock()

        async def create(*args, **kwargs):
            return dynamic_client

        mock_dyn.side_effect = create
        api_resource = AsyncMock()
        if error is not None:
            api_resource.get = AsyncMock(side_effect=error)
        else:
            obj = Mock()
            obj.to_dict.return_value = workflow_dict
            api_resource.get = AsyncMock(return_value=obj)
        dynamic_client.resources.get = AsyncMock(return_value=api_resource)

    def _core(self, mock_core, pods, log_text=None, log_error=None):
        core = Mock()
        core.list_namespaced_pod = AsyncMock(return_value=Mock(items=pods))
        core.read_namespaced_pod_log = AsyncMock(return_value=log_text, side_effect=log_error)
        mock_core.return_value = core
        return core

    @patch("ark_api.api.v1.workflow_runs.CoreV1Api")
    @patch("ark_api.api.v1.workflow_runs.create_dynamic_client")
    def test_returns_nodes_with_timings_trace_ids_and_log_excerpt(self, mock_dyn, mock_core, _api):
        self._dynamic_client(mock_dyn, workflow())
        core = self._core(mock_core, [pod()], log_text="one\ntwo\nthree\n")

        r = self.client.get(RUN_PATH + "?log_lines=2")

        self.assertEqual(r.status_code, 200)
        body = r.json()
        self.assertEqual((body["name"], body["uid"], body["phase"]), ("wf", "uid-1", "Succeeded"))
        self.assertEqual(body["trace_id"], "4bf92f3577b34da6a3ce929d0e0e4736")
        self.assertEqual([n["id"] for n in body["nodes"]], ["wf", "wf-123"])
        step = body["nodes"][1]
        self.assertEqual(step["template_name"], "query")
        self.assertEqual(step["pod_name"], "wf-query-123")
        self.assertEqual(step["span_id"], "00f067aa0ba902b7")
        self.assertEqual(step["exit_code"], "0")
        self.assertEqual(step["log"], {"excerpt": "two\nthree", "truncated": True, "source": "pod"})
        self.assertIsNone(body["nodes"][0]["log"])
        core.read_namespaced_pod_log.assert_awaited_once_with(
            name="wf-query-123", namespace="default", container="main", tail_lines=5000
        )

    @patch("ark_api.api.v1.workflow_runs.CoreV1Api")
    @patch("ark_api.api.v1.workflow_runs.create_dynamic_client")
    def test_drops_argo_executor_lines_from_log_excerpt(self, mock_dyn, mock_core, _api):
        self._dynamic_client(mock_dyn, workflow())
        self._core(mock_core, [pod()], log_text=(
            "step output\n"
            'time=2026-11-18T09:29:00Z level=INFO msg="sub-process exited" argo=true error=<nil>\n'
            'time=2026-11-18T09:29:00Z level=INFO msg="saving parameter" argo=true src=/tmp/text.txt\n'
        ))

        step = self.client.get(RUN_PATH + "?log_lines=2").json()["nodes"][1]

        self.assertEqual(step["log"], {"excerpt": "step output", "truncated": False, "source": "pod"})

    @patch("ark_api.api.v1.workflow_runs.CoreV1Api")
    @patch("ark_api.api.v1.workflow_runs.create_dynamic_client")
    def test_redacts_credentials_in_parameters_messages_and_logs(self, mock_dyn, mock_core, _api):
        self._dynamic_client(mock_dyn, workflow())
        self._core(mock_core, [pod()], log_text="Authorization: Bearer abc.def\n")

        step = self.client.get(RUN_PATH).json()["nodes"][1]

        self.assertEqual(step["inputs"], [
            {"name": "input", "value": "hello"},
            {"name": "api_key", "value": "[REDACTED]"},
        ])
        self.assertEqual(step["outputs"], [{"name": "response", "value": "password=[REDACTED]"}])
        self.assertEqual(step["message"], "token=[REDACTED]")
        self.assertNotIn("abc.def", step["log"]["excerpt"])

    @patch("ark_api.api.v1.workflow_runs.CoreV1Api")
    @patch("ark_api.api.v1.workflow_runs.create_dynamic_client")
    def test_no_log_when_pod_is_gone(self, mock_dyn, mock_core, _api):
        self._dynamic_client(mock_dyn, workflow())
        core = self._core(mock_core, [])

        step = self.client.get(RUN_PATH).json()["nodes"][1]

        self.assertIsNone(step["log"])
        self.assertIsNone(step["pod_name"])
        core.read_namespaced_pod_log.assert_not_called()

    @patch("ark_api.api.v1.workflow_runs.CoreV1Api")
    @patch("ark_api.api.v1.workflow_runs.create_dynamic_client")
    def test_no_log_when_container_logs_are_unavailable(self, mock_dyn, mock_core, _api):
        self._dynamic_client(mock_dyn, workflow())
        self._core(mock_core, [pod()], log_error=ApiException(status=400, reason="container logs gone"))

        step = self.client.get(RUN_PATH).json()["nodes"][1]

        self.assertIsNone(step["log"])

    @patch("ark_api.api.v1.workflow_runs.CoreV1Api")
    @patch("ark_api.api.v1.workflow_runs.create_dynamic_client")
    def test_log_lines_zero_skips_logs(self, mock_dyn, mock_core, _api):
        self._dynamic_client(mock_dyn, workflow())
        core = self._core(mock_core, [pod()], log_text="x\n")

        step = self.client.get(RUN_PATH + "?log_lines=0").json()["nodes"][1]

        self.assertIsNone(step["log"])
        core.read_namespaced_pod_log.assert_not_called()

    @patch("ark_api.api.v1.workflow_runs.CoreV1Api")
    @patch("ark_api.api.v1.workflow_runs.create_dynamic_client")
    def test_forbidden_pod_log_is_not_hidden(self, mock_dyn, mock_core, _api):
        self._dynamic_client(mock_dyn, workflow())
        self._core(mock_core, [pod()], log_error=ApiException(status=403, reason="Forbidden"))

        r = self.client.get(RUN_PATH)

        self.assertEqual(r.status_code, 403)

    @patch("ark_api.api.v1.workflow_runs.CoreV1Api")
    @patch("ark_api.api.v1.workflow_runs.create_dynamic_client")
    def test_missing_workflow_returns_not_found(self, mock_dyn, mock_core, _api):
        self._dynamic_client(mock_dyn, error=ApiException(status=404, reason="Not Found"))
        self._core(mock_core, [])

        r = self.client.get(RUN_PATH)

        self.assertEqual(r.status_code, 404)


    @patch("ark_api.api.v1.workflow_runs.CoreV1Api")
    @patch("ark_api.api.v1.workflow_runs.create_dynamic_client")
    def test_reads_compressed_node_status(self, mock_dyn, mock_core, _api):
        from ark_api.api.v1.workflow_lifecycle import compress_node_status

        self._dynamic_client(mock_dyn, compress_node_status(workflow()))
        self._core(mock_core, [pod()], log_text="x\n")

        body = self.client.get(RUN_PATH).json()

        self.assertEqual([n["id"] for n in body["nodes"]], ["wf", "wf-123"])
        self.assertEqual(body["trace_id"], "4bf92f3577b34da6a3ce929d0e0e4736")

    @patch("ark_api.api.v1.workflow_runs.CoreV1Api")
    @patch("ark_api.api.v1.workflow_runs.create_dynamic_client")
    def test_offloaded_node_status_returns_conflict(self, mock_dyn, mock_core, _api):
        offloaded = workflow()
        offloaded["status"].pop("nodes")
        offloaded["status"]["offloadNodeStatusVersion"] = "fnv:123"
        self._dynamic_client(mock_dyn, offloaded)
        self._core(mock_core, [])

        r = self.client.get(RUN_PATH)

        self.assertEqual(r.status_code, 409)
        self.assertIn("offloaded", r.json()["detail"])

    @patch("ark_api.api.v1.workflow_runs.CoreV1Api")
    @patch("ark_api.api.v1.workflow_runs.create_dynamic_client")
    def test_redacts_credentials_in_node_names(self, mock_dyn, mock_core, _api):
        run = workflow()
        step = run["status"]["nodes"]["wf-123"]
        step["name"] = "wf[0].ask(0:api_key:opaque123,user:bob)"
        step["displayName"] = "ask(0:api_key:opaque123,user:bob)"
        self._dynamic_client(mock_dyn, run)
        self._core(mock_core, [pod()], log_text="x\n")

        node = self.client.get(RUN_PATH).json()["nodes"][1]

        self.assertEqual(node["name"], "wf[0].ask(0:api_key:[REDACTED],user:bob)")
        self.assertEqual(node["display_name"], "ask(0:api_key:[REDACTED],user:bob)")

    @patch("ark_api.api.v1.workflow_runs.CoreV1Api")
    @patch("ark_api.api.v1.workflow_runs.create_dynamic_client")
    def test_redacts_parameters_whose_name_contains_a_credential_word(self, mock_dyn, mock_core, _api):
        sensitive = ["openai_api_key", "db_password", "GITHUB_TOKEN", "slack-token", "access-token", "secret_key", "openaiApiKey"]
        run = workflow()
        run["status"]["nodes"]["wf-123"]["inputs"] = {"parameters": (
            [{"name": name, "value": "opaque123"} for name in sensitive]
            + [{"name": "max_tokens", "value": "500"}, {"name": "tokenizer", "value": "cl100k"}]
        )}
        self._dynamic_client(mock_dyn, run)
        self._core(mock_core, [pod()], log_text="x\n")

        inputs = {p["name"]: p["value"] for p in self.client.get(RUN_PATH).json()["nodes"][1]["inputs"]}

        self.assertEqual({name: inputs[name] for name in sensitive}, dict.fromkeys(sensitive, "[REDACTED]"))
        self.assertEqual((inputs["max_tokens"], inputs["tokenizer"]), ("500", "cl100k"))


    @patch("ark_api.api.v1.workflow_runs.CoreV1Api")
    @patch("ark_api.api.v1.workflow_runs.create_dynamic_client")
    def test_redacts_secret_key_from_a_with_items_entry(self, mock_dyn, mock_core, _api):
        run = workflow()
        step = run["status"]["nodes"]["wf-123"]
        step["name"] = "wf[0].ask(1:secret_key:sk-opaque-333,user:bob)"
        step["displayName"] = "ask(1:secret_key:sk-opaque-333,user:bob)"
        step["inputs"] = {"parameters": [{"name": "item", "value": '{"secret_key":"sk-opaque-333","user":"bob"}'}]}
        self._dynamic_client(mock_dyn, run)
        self._core(mock_core, [pod()], log_text="x\n")

        node = self.client.get(RUN_PATH).json()["nodes"][1]

        for value in (node["name"], node["display_name"], node["inputs"][0]["value"]):
            self.assertNotIn("sk-opaque-333", value)
            self.assertIn("bob", value)


    @patch.dict(os.environ, {"ARGO_SERVER_URL": ARGO_URL})
    @patch("ark_api.api.v1.resources.client.AuthorizationV1Api")
    @patch("ark_api.api.v1.workflow_runs.CoreV1Api")
    @patch("ark_api.api.v1.workflow_runs.create_dynamic_client")
    def test_reads_the_archive_when_the_pod_is_gone(self, mock_dyn, mock_core, mock_auth, _api):
        mock_auth.return_value = access_review(True)
        self._dynamic_client(mock_dyn, workflow())
        self._core(mock_core, [])
        calls = []
        archived = 'password=hunter2\nmsg="saving" argo=true\nlast line\n'

        with patch("ark_api.api.v1.argo_server.httpx.AsyncClient", argo_returning(calls, text=archived)):
            step = self.client.get(RUN_PATH).json()["nodes"][1]

        self.assertEqual(step["log"], {"excerpt": "password=[REDACTED]\nlast line", "truncated": False, "source": "archive"})
        self.assertIsNone(step["pod_name"])
        self.assertEqual(calls, [ARCHIVE_PATH])

    @patch.dict(os.environ, {"ARGO_SERVER_URL": ARGO_URL})
    @patch("ark_api.api.v1.resources.client.AuthorizationV1Api")
    @patch("ark_api.api.v1.workflow_runs.CoreV1Api")
    @patch("ark_api.api.v1.workflow_runs.create_dynamic_client")
    def test_reads_the_archive_when_container_logs_are_unavailable(self, mock_dyn, mock_core, mock_auth, _api):
        mock_auth.return_value = access_review(True)
        self._dynamic_client(mock_dyn, workflow())
        self._core(mock_core, [pod()], log_error=ApiException(status=400, reason="container logs gone"))
        calls = []

        with patch("ark_api.api.v1.argo_server.httpx.AsyncClient", argo_returning(calls)):
            step = self.client.get(RUN_PATH).json()["nodes"][1]

        self.assertEqual(step["log"]["source"], "archive")
        self.assertEqual(step["pod_name"], "wf-query-123")

    @patch.dict(os.environ, {"ARGO_SERVER_URL": ARGO_URL})
    @patch("ark_api.api.v1.resources.client.AuthorizationV1Api")
    @patch("ark_api.api.v1.workflow_runs.CoreV1Api")
    @patch("ark_api.api.v1.workflow_runs.create_dynamic_client")
    def test_archive_requires_pod_log_access(self, mock_dyn, mock_core, mock_auth, _api):
        mock_auth.return_value = access_review(False)
        self._dynamic_client(mock_dyn, workflow())
        self._core(mock_core, [])
        calls = []

        with patch("ark_api.api.v1.argo_server.httpx.AsyncClient", argo_returning(calls)):
            r = self.client.get(RUN_PATH)

        self.assertEqual(r.status_code, 403)
        self.assertEqual(calls, [])

    @patch.dict(os.environ, {"ARGO_SERVER_URL": ARGO_URL})
    @patch("ark_api.api.v1.resources.client.AuthorizationV1Api")
    @patch("ark_api.api.v1.workflow_runs.CoreV1Api")
    @patch("ark_api.api.v1.workflow_runs.create_dynamic_client")
    def test_argo_server_auth_failure_returns_the_run_without_the_log(self, mock_dyn, mock_core, mock_auth, _api):
        mock_auth.return_value = access_review(True)
        self._dynamic_client(mock_dyn, workflow())
        self._core(mock_core, [])

        with patch("ark_api.api.v1.argo_server.httpx.AsyncClient", argo_returning([], status_code=401)):
            r = self.client.get(RUN_PATH)

        self.assertEqual(r.status_code, 200)
        self.assertIsNone(r.json()["nodes"][1]["log"])

    @patch.dict(os.environ, {"ARGO_SERVER_URL": ""})
    @patch("ark_api.api.v1.workflow_runs.CoreV1Api")
    @patch("ark_api.api.v1.workflow_runs.create_dynamic_client")
    def test_no_archive_lookup_without_argo_server(self, mock_dyn, mock_core, _api):
        self._dynamic_client(mock_dyn, workflow())
        self._core(mock_core, [])

        step = self.client.get(RUN_PATH).json()["nodes"][1]

        self.assertIsNone(step["log"])


    @patch.dict(os.environ, {"ARGO_SERVER_URL": ARGO_URL})
    @patch("ark_api.api.v1.resources.client.AuthorizationV1Api")
    @patch("ark_api.api.v1.workflow_runs.CoreV1Api")
    @patch("ark_api.api.v1.workflow_runs.create_dynamic_client")
    def test_unresponsive_argo_server_is_tried_once_per_run(self, mock_dyn, mock_core, mock_auth, _api):
        mock_auth.return_value = access_review(True)
        self._dynamic_client(mock_dyn, workflow_with_steps(3))
        self._core(mock_core, [])
        calls = []

        def handler(request):
            calls.append(request.url.path)
            raise httpx.ConnectTimeout("timed out", request=request)

        def factory(**kwargs):
            return REAL_ASYNC_CLIENT(transport=httpx.MockTransport(handler), **kwargs)

        with patch("ark_api.api.v1.argo_server.httpx.AsyncClient", factory):
            r = self.client.get(RUN_PATH)

        self.assertEqual(r.status_code, 200)
        self.assertEqual([n["log"] for n in r.json()["nodes"] if n["type"] == "Pod"], [None, None, None])
        self.assertEqual(len(calls), 1)

    @patch.dict(os.environ, {"ARGO_SERVER_URL": ARGO_URL})
    @patch("ark_api.api.v1.resources.client.AuthorizationV1Api")
    @patch("ark_api.api.v1.workflow_runs.CoreV1Api")
    @patch("ark_api.api.v1.workflow_runs.create_dynamic_client")
    def test_a_step_without_an_archive_does_not_skip_the_others(self, mock_dyn, mock_core, mock_auth, _api):
        mock_auth.return_value = access_review(True)
        self._dynamic_client(mock_dyn, workflow_with_steps(2))
        self._core(mock_core, [])

        def handler(request):
            if "/step-0/" in request.url.path:
                return httpx.Response(404, text="not found")
            return httpx.Response(200, text="second step\n")

        def factory(**kwargs):
            return REAL_ASYNC_CLIENT(transport=httpx.MockTransport(handler), **kwargs)

        with patch("ark_api.api.v1.argo_server.httpx.AsyncClient", factory):
            steps = [n for n in self.client.get(RUN_PATH).json()["nodes"] if n["type"] == "Pod"]

        self.assertIsNone(steps[0]["log"])
        self.assertEqual(steps[1]["log"]["excerpt"], "second step")


if __name__ == "__main__":
    unittest.main()
