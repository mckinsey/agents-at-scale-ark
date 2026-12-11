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

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
)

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
