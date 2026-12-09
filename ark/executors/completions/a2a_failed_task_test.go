package completions

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"
	"trpc.group/trpc-go/trpc-a2a-go/protocol"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
	arkv1prealpha1 "mckinsey.com/ark/api/v1prealpha1"
	arka2a "mckinsey.com/ark/internal/a2a"
	arkann "mckinsey.com/ark/internal/annotations"
	eventingnoop "mckinsey.com/ark/internal/eventing/noop"
	"mckinsey.com/ark/internal/eventing/recorder"
)

const failureReason = "AGENT_FAILED_REASON"

func failedStatus(state string) protocol.TaskStatus {
	return protocol.TaskStatus{
		State:   protocol.TaskState(state),
		Message: &protocol.Message{Role: protocol.MessageRoleAgent, Parts: []protocol.Part{protocol.NewTextPart(failureReason)}},
	}
}

func TestConsumeA2AStreamEventsFailedTaskStatesReturnError(t *testing.T) {
	shapes := map[string]func(state string) protocol.StreamingMessageResult{
		"task": func(state string) protocol.StreamingMessageResult {
			return &protocol.Task{ID: "task-1", ContextID: "ctx-1", Status: failedStatus(state)}
		},
		"final status-update": func(state string) protocol.StreamingMessageResult {
			return &protocol.TaskStatusUpdateEvent{TaskID: "task-1", ContextID: "ctx-1", Final: true, Status: failedStatus(state)}
		},
	}
	for shapeName, shape := range shapes {
		for _, state := range []string{arka2a.TaskStateFailed, arka2a.TaskStateCanceled, arka2a.TaskStateRejected} {
			t.Run(shapeName+"/"+state, func(t *testing.T) {
				result, stream, err := streamEvents(t,
					&protocol.TaskStatusUpdateEvent{TaskID: "task-1", ContextID: "ctx-1", Status: protocol.TaskStatus{State: protocol.TaskState(arka2a.TaskStateWorking)}},
					shape(state),
				)

				require.Error(t, err)
				assert.Nil(t, result)
				if state == arka2a.TaskStateFailed {
					assert.Equal(t, failureReason, err.Error())
				} else {
					assert.Contains(t, err.Error(), state)
				}
				assert.NotContains(t, contentTexts(stream.chunks), failureReason, "the failure text is not streamed as the agent's answer")
			})
		}
	}
}

func TestConsumeA2AStreamEventsCompletedAfterWorkingTaskSucceeds(t *testing.T) {
	result, _, err := streamEvents(t,
		&protocol.Task{ID: "task-1", ContextID: "ctx-1", Status: protocol.TaskStatus{State: protocol.TaskState(arka2a.TaskStateWorking)}},
		&protocol.TaskStatusUpdateEvent{
			TaskID: "task-1", ContextID: "ctx-1", Final: true,
			Status: protocol.TaskStatus{State: protocol.TaskState(arka2a.TaskStateCompleted), Message: &protocol.Message{Parts: []protocol.Part{protocol.NewTextPart("done")}}},
		},
	)

	require.NoError(t, err)
	assert.Equal(t, "done", result.A2AResponse.Content)
}

func failingA2AServer(t *testing.T, streamResult map[string]any) *httptest.Server {
	t.Helper()
	failedTask := map[string]any{
		"kind": "task", "id": "task-1", "contextId": "ctx-1",
		"status": map[string]any{"state": "failed", "message": map[string]any{
			"kind": "message", "messageId": "m-1", "role": "agent",
			"parts": []map[string]any{{"kind": "text", "text": failureReason}},
		}},
	}
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ID     any    `json:"id"`
			Method string `json:"method"`
		}
		require.NoError(t, json.NewDecoder(r.Body).Decode(&req))
		switch req.Method {
		case "message/stream":
			body, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": streamResult})
			require.NoError(t, err)
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = fmt.Fprintf(w, "data: %s\n\n", body)
		default:
			w.Header().Set("Content-Type", "application/json")
			require.NoError(t, json.NewEncoder(w).Encode(map[string]any{"jsonrpc": "2.0", "id": req.ID, "result": failedTask}))
		}
	}))
}

func TestExecuteFailedA2ATaskErrorsOnStreamingAndNonStreaming(t *testing.T) {
	failedStatusMap := map[string]any{"state": "failed", "message": map[string]any{
		"kind": "message", "messageId": "m-1", "role": "agent",
		"parts": []map[string]any{{"kind": "text", "text": failureReason}},
	}}
	streamResults := map[string]map[string]any{
		"task":          {"kind": "task", "id": "task-1", "contextId": "ctx-1", "status": failedStatusMap},
		"status-update": {"kind": "status-update", "taskId": "task-1", "contextId": "ctx-1", "final": true, "status": failedStatusMap},
	}

	scheme := runtime.NewScheme()
	require.NoError(t, arkv1alpha1.AddToScheme(scheme))
	require.NoError(t, arkv1prealpha1.AddToScheme(scheme))
	require.NoError(t, corev1.AddToScheme(scheme))
	a2aServer := &arkv1prealpha1.A2AServer{ObjectMeta: metav1.ObjectMeta{Name: "stub", Namespace: "default"}}

	for shape, streamResult := range streamResults {
		server := failingA2AServer(t, streamResult)
		for _, streaming := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s/streaming=%t", shape, streaming), func(t *testing.T) {
				k8sClient := fake.NewClientBuilder().WithScheme(scheme).WithObjects(a2aServer.DeepCopy()).Build()
				emitter := eventingnoop.NewNoopEventEmitter()
				engine := NewA2AExecutionEngine(k8sClient, recorder.NewA2aRecorder(emitter, emitter))
				annotations := map[string]string{
					arkann.A2AServerAddress:      server.URL,
					arkann.A2AServerName:         "stub",
					arkann.A2AStreamingSupported: fmt.Sprintf("%t", streaming),
				}
				stream := &mockEventStream{}

				result, err := engine.Execute(context.Background(), "stub-agent", "default", annotations, "", NewUserMessage("hello"), stream)

				require.Error(t, err)
				assert.Nil(t, result)
				assert.True(t, strings.Contains(err.Error(), failureReason), "error %q names the agent's failure", err.Error())
				assert.NotContains(t, contentTexts(stream.chunks), failureReason)
			})
		}
		server.Close()
	}
}
