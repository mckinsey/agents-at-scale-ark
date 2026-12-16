package completions

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-logr/logr/funcr"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	logf "sigs.k8s.io/controller-runtime/pkg/log"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
	telemetrynoop "mckinsey.com/ark/internal/telemetry/noop"
)

func TestHTTPEventStream_CompletionIsSentWhenChunkStreamStalls(t *testing.T) {
	original := streamDrainTimeout
	streamDrainTimeout = 100 * time.Millisecond
	t.Cleanup(func() { streamDrainTimeout = original })

	release := make(chan struct{})
	var completed sync.WaitGroup
	completed.Add(1)
	broker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/complete") {
			completed.Done()
			w.WriteHeader(http.StatusOK)
			return
		}
		_, _ = io.Copy(io.Discard, r.Body)
		<-release
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(broker.Close)
	t.Cleanup(func() { close(release) })

	stream := &HTTPEventStream{
		baseURL:   broker.URL,
		queryName: "stalled-query",
		client:    &http.Client{Timeout: 5 * time.Second},
	}
	require.NoError(t, stream.StreamChunk(context.Background(), map[string]string{"id": "chatcmpl-final"}))

	started := time.Now()
	require.NoError(t, stream.NotifyCompletion(context.Background()))

	assert.Less(t, time.Since(started), 2*time.Second, "completion must not wait past the drain timeout")
	completed.Wait()
}

func TestStreamToolResultLogsSendFailure(t *testing.T) {
	var logged []string
	ctx := logf.IntoContext(context.Background(), funcr.New(func(prefix, args string) {
		logged = append(logged, prefix+" "+args)
	}, funcr.Options{}))

	state := &executionState{
		target:      &arkv1alpha1.QueryTarget{Type: "tool", Name: "say-hello"},
		eventStream: &errorEventStream{},
	}
	streamToolResult(ctx, state, []Message{NewAssistantMessage("Hello from the tool")})

	assert.Contains(t, strings.Join(logged, "\n"), "failed to stream tool result")
}

func TestDispatchTargetStreamsToolAnswer(t *testing.T) {
	tool := &arkv1alpha1.Tool{
		ObjectMeta: metav1.ObjectMeta{Name: BuiltinToolNoop, Namespace: "default"},
		Spec:       arkv1alpha1.ToolSpec{Type: "builtin"},
	}
	h := newTestHandler(tool)
	_, span := telemetrynoop.NewTracer().Start(context.Background(), "test")
	stream := &mockEventStream{}
	state := &executionState{
		query:         arkv1alpha1.Query{ObjectMeta: metav1.ObjectMeta{Name: "tool-query", Namespace: "default"}},
		target:        &arkv1alpha1.QueryTarget{Type: "tool", Name: BuiltinToolNoop},
		inputMessages: []Message{NewUserMessage("hello")},
		eventStream:   stream,
		querySpan:     span,
		targetSpan:    span,
	}

	_, messages, err := h.dispatchTarget(context.Background(), state)

	require.NoError(t, err)
	require.Len(t, messages, 1)
	assert.Equal(t, []string{"map[input:hello]"}, contentTexts(stream.chunks))
}

func TestHTTPEventStream_CompletionWaitsForFinalChunk(t *testing.T) {
	var mu sync.Mutex
	var order []string
	record := func(event string) {
		mu.Lock()
		defer mu.Unlock()
		order = append(order, event)
	}

	broker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/complete") {
			record("complete")
			w.WriteHeader(http.StatusOK)
			return
		}
		_, _ = io.Copy(io.Discard, r.Body)
		time.Sleep(200 * time.Millisecond)
		record("chunks-stored")
		w.WriteHeader(http.StatusOK)
	}))
	defer broker.Close()

	stream := &HTTPEventStream{
		baseURL:   broker.URL,
		queryName: "tool-query",
		client:    &http.Client{Timeout: 5 * time.Second},
	}

	require.NoError(t, stream.StreamChunk(context.Background(), map[string]string{"id": "chatcmpl-final"}))
	require.NoError(t, stream.NotifyCompletion(context.Background()))

	mu.Lock()
	defer mu.Unlock()
	assert.Equal(t, []string{"chunks-stored", "complete"}, order,
		"completion must not reach the broker before the final chunk is stored")
}

func TestStreamToolResult(t *testing.T) {
	newState := func(stream EventStreamInterface) *executionState {
		return &executionState{
			query:       arkv1alpha1.Query{},
			target:      &arkv1alpha1.QueryTarget{Type: "tool", Name: "say-hello"},
			eventStream: stream,
		}
	}
	answer := []Message{NewAssistantMessage("Hello from the tool")}

	t.Run("streams the tool answer as an assistant content chunk", func(t *testing.T) {
		stream := &mockEventStream{}
		streamToolResult(context.Background(), newState(stream), answer)

		assert.Equal(t, []string{"Hello from the tool"}, contentTexts(stream.chunks))
		assert.Equal(t, []string{"assistant"}, chunkRoles(stream.chunks))
	})

	t.Run("sends nothing when the tool returned no text", func(t *testing.T) {
		stream := &mockEventStream{}
		streamToolResult(context.Background(), newState(stream), nil)

		assert.Empty(t, stream.chunks)
	})

	t.Run("does nothing without an event stream", func(t *testing.T) {
		assert.NotPanics(t, func() {
			streamToolResult(context.Background(), newState(nil), answer)
		})
	})
}
