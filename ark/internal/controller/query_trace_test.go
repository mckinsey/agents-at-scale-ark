/* Copyright 2025. McKinsey & Company */

package controller

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
)

type traceBroker struct {
	mu       sync.Mutex
	durable  bool
	statuses []int
	requests []*http.Request
	bodies   [][]byte
}

func newTraceBroker(t *testing.T, statuses ...int) (*traceBroker, string) {
	t.Helper()
	b := &traceBroker{statuses: statuses}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		b.mu.Lock()
		b.requests = append(b.requests, r)
		b.bodies = append(b.bodies, body)
		status := http.StatusOK
		if len(b.statuses) > 0 {
			status = b.statuses[0]
			if len(b.statuses) > 1 {
				b.statuses = b.statuses[1:]
			}
		}
		durable := b.durable
		b.mu.Unlock()
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(map[string]any{"durable": durable})
	}))
	t.Cleanup(srv.Close)
	return b, srv.URL
}

func (b *traceBroker) calls() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.requests)
}

func traceQuery(raw string) *arkv1alpha1.Query {
	q := newRetryTestQuery()
	q.UID = types.UID("query-uid-123")
	q.Status.ConversationId = "conv-1"
	q.Status.Response = &arkv1alpha1.Response{
		Target:  arkv1alpha1.QueryTarget{Type: "agent", Name: "catalog"},
		Content: "final answer",
		Raw:     raw,
		Phase:   statusDone,
	}
	return q
}

func traceCondition(t *testing.T, q *arkv1alpha1.Query) *metav1.Condition {
	t.Helper()
	return meta.FindStatusCondition(q.Status.Conditions, string(arkv1alpha1.QueryTraceStored))
}

func TestStoreQueryTraceWritesTheFullTrace(t *testing.T) {
	broker, url := newTraceBroker(t)
	broker.durable = true
	raw := toolTrace(1000, 2)
	q := traceQuery(raw)
	r := &QueryReconciler{brokerEndpoint: brokerAt(url)}

	r.storeQueryTrace(context.Background(), q)

	require.Equal(t, 1, broker.calls())
	assert.Equal(t, http.MethodPut, broker.requests[0].Method)
	assert.Equal(t, "/query-traces/query-uid-123", broker.requests[0].URL.Path)
	var sent map[string]any
	require.NoError(t, json.Unmarshal(broker.bodies[0], &sent))
	assert.Equal(t, "default", sent["namespace"])
	assert.Equal(t, "retry-q", sent["query_name"])
	assert.Equal(t, "conv-1", sent["conversation_id"])
	assert.Len(t, sent["messages"], 5)
	cond := traceCondition(t, q)
	require.NotNil(t, cond)
	assert.Equal(t, metav1.ConditionTrue, cond.Status)
	assert.Equal(t, reasonTraceStored, cond.Reason)
	assert.Equal(t, buildFallbackRaw("final answer"), q.Status.Response.Raw, "raw keeps only the answer once the trace is stored")
	assert.Equal(t, "final answer", q.Status.Response.Content)
}

func TestStoreQueryTraceKeepsRawWhenTheBrokerIsNotDurable(t *testing.T) {
	_, url := newTraceBroker(t)
	raw := toolTrace(1000, 2)
	q := traceQuery(raw)
	r := &QueryReconciler{brokerEndpoint: brokerAt(url)}

	r.storeQueryTrace(context.Background(), q)

	cond := traceCondition(t, q)
	require.NotNil(t, cond)
	assert.Equal(t, metav1.ConditionTrue, cond.Status)
	assert.Equal(t, reasonTraceStoredInMemory, cond.Reason)
	assert.Equal(t, raw, q.Status.Response.Raw, "raw stays the copy of record while the broker keeps traces in memory")
}

func TestStoreQueryTraceTreatsAnUnreadableAnswerAsNotDurable(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("OK"))
	}))
	t.Cleanup(srv.Close)
	raw := toolTrace(10, 1)
	q := traceQuery(raw)

	(&QueryReconciler{brokerEndpoint: brokerAt(srv.URL)}).storeQueryTrace(context.Background(), q)

	assert.Equal(t, reasonTraceStoredInMemory, traceCondition(t, q).Reason)
	assert.Equal(t, raw, q.Status.Response.Raw)
}

func TestStoreQueryTraceReportsAMissingBroker(t *testing.T) {
	q := traceQuery(toolTrace(10, 1))
	r := &QueryReconciler{brokerEndpoint: brokerAt("")}

	r.storeQueryTrace(context.Background(), q)

	assert.Equal(t, toolTrace(10, 1), q.Status.Response.Raw)
	cond := traceCondition(t, q)
	require.NotNil(t, cond)
	assert.Equal(t, metav1.ConditionFalse, cond.Status)
	assert.Equal(t, reasonTraceNoBroker, cond.Reason)
}

func TestStoreQueryTraceSkipsAResponseWithoutMessages(t *testing.T) {
	broker, url := newTraceBroker(t)
	r := &QueryReconciler{brokerEndpoint: brokerAt(url)}

	for _, raw := range []string{"{}", "", "not json"} {
		q := traceQuery(raw)
		r.storeQueryTrace(context.Background(), q)
		assert.Nil(t, traceCondition(t, q), "raw %q", raw)
	}
	q := traceQuery("")
	q.Status.Response = nil
	r.storeQueryTrace(context.Background(), q)

	assert.Equal(t, 0, broker.calls())
}

func TestStoreQueryTraceRetriesTransientBrokerErrors(t *testing.T) {
	broker, url := newTraceBroker(t, http.StatusServiceUnavailable, http.StatusTooManyRequests, http.StatusOK)
	q := traceQuery(toolTrace(10, 1))
	r := &QueryReconciler{brokerEndpoint: brokerAt(url)}

	r.storeQueryTrace(context.Background(), q)

	assert.Equal(t, 3, broker.calls())
	assert.Equal(t, metav1.ConditionTrue, traceCondition(t, q).Status)
}

func TestStoreQueryTraceGivesUpAfterTheLastAttempt(t *testing.T) {
	broker, url := newTraceBroker(t, http.StatusInternalServerError)
	q := traceQuery(toolTrace(10, 1))
	r := &QueryReconciler{brokerEndpoint: brokerAt(url)}

	r.storeQueryTrace(context.Background(), q)

	assert.Equal(t, queryTraceWriteAttempts, broker.calls())
	assert.Equal(t, toolTrace(10, 1), q.Status.Response.Raw, "raw keeps the messages when the trace is not stored")
	cond := traceCondition(t, q)
	assert.Equal(t, metav1.ConditionFalse, cond.Status)
	assert.Equal(t, reasonTraceWriteFailed, cond.Reason)
}

func TestStoreQueryTraceDoesNotRetryPermanentErrors(t *testing.T) {
	cases := map[int]string{
		http.StatusNotFound:              reasonTraceBrokerUnsupported,
		http.StatusMethodNotAllowed:      reasonTraceBrokerUnsupported,
		http.StatusRequestEntityTooLarge: reasonTraceTooLarge,
		http.StatusBadRequest:            reasonTraceWriteFailed,
	}
	for status, reason := range cases {
		broker, url := newTraceBroker(t, status)
		q := traceQuery(toolTrace(10, 1))
		r := &QueryReconciler{brokerEndpoint: brokerAt(url)}

		r.storeQueryTrace(context.Background(), q)

		assert.Equal(t, 1, broker.calls(), "status %d", status)
		cond := traceCondition(t, q)
		assert.Equal(t, metav1.ConditionFalse, cond.Status, "status %d", status)
		assert.Equal(t, reason, cond.Reason, "status %d", status)
	}
}

func TestQueryTraceLeavesOnlyTheAnswerInTheStatus(t *testing.T) {
	broker, url := newTraceBroker(t)
	broker.durable = true
	raw := toolTrace(200_000, 4)
	q := traceQuery(raw)
	c := fake.NewClientBuilder().WithScheme(newTestScheme()).
		WithObjects(q).
		WithStatusSubresource(&arkv1alpha1.Query{}).
		Build()
	r := &QueryReconciler{Client: c, Scheme: c.Scheme(), MaxQueryResponseBytes: 64 * 1024, brokerEndpoint: brokerAt(url)}

	r.storeQueryTrace(context.Background(), q)
	require.NoError(t, r.persistTerminalResult(context.Background(), q, statusDone, &metav1.Duration{}))

	var sent queryTraceRequest
	require.NoError(t, json.Unmarshal(broker.bodies[0], &sent))
	assert.JSONEq(t, raw, string(sent.Messages))
	got := getQuery(t, c)
	assert.Equal(t, buildFallbackRaw("final answer"), got.Status.Response.Raw)
	assert.Nil(t, meta.FindStatusCondition(got.Status.Conditions, string(arkv1alpha1.QueryResponseTruncated)),
		"an answer-only status needs no truncation")
	stored := meta.FindStatusCondition(got.Status.Conditions, string(arkv1alpha1.QueryTraceStored))
	require.NotNil(t, stored, "the condition must survive the status refetch")
	assert.Equal(t, metav1.ConditionTrue, stored.Status)
}

func TestDeleteBrokerQueryTrace(t *testing.T) {
	srv, capturedMethod, capturedPath := makeBrokerServer(t, http.StatusOK)
	r := &QueryReconciler{brokerEndpoint: brokerAt(srv.URL)}

	require.NoError(t, r.deleteBrokerQueryTrace(context.Background(), testQuery()))

	assert.Equal(t, http.MethodDelete, *capturedMethod)
	assert.Equal(t, "/query-traces/query-uid-123", *capturedPath)
}

func TestDeleteBrokerQueryTraceSkipsABrokerWithoutTheRoute(t *testing.T) {
	srv, _, _ := makeBrokerServer(t, http.StatusNotFound)
	r := &QueryReconciler{brokerEndpoint: brokerAt(srv.URL)}

	assert.NoError(t, r.deleteBrokerQueryTrace(context.Background(), testQuery()))
}

func TestStoreQueryTraceReportsABrokerLookupFailure(t *testing.T) {
	q := traceQuery(toolTrace(10, 1))
	r := &QueryReconciler{brokerEndpoint: func(context.Context, string) (string, error) {
		return "", errors.New("configmap unreadable")
	}}

	r.storeQueryTrace(context.Background(), q)

	cond := traceCondition(t, q)
	require.NotNil(t, cond)
	assert.Equal(t, metav1.ConditionFalse, cond.Status)
	assert.Equal(t, reasonTraceWriteFailed, cond.Reason)
	assert.Contains(t, cond.Message, "configmap unreadable")
}

func TestStoreQueryTraceRetriesAnUnreachableBroker(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	unreachable := srv.URL
	srv.Close()
	q := traceQuery(toolTrace(10, 1))
	r := &QueryReconciler{brokerEndpoint: brokerAt(unreachable)}

	r.storeQueryTrace(context.Background(), q)

	cond := traceCondition(t, q)
	require.NotNil(t, cond)
	assert.Equal(t, metav1.ConditionFalse, cond.Status)
	assert.Equal(t, reasonTraceWriteFailed, cond.Reason)
	assert.Contains(t, cond.Message, "connection refused")
}

func TestPutQueryTraceStopsRetryingWhenTheContextEnds(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	calls := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls++
		cancel()
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	t.Cleanup(srv.Close)

	_, err := putQueryTrace(ctx, srv.URL, "query-uid-123", []byte("{}"))

	var writeErr *queryTraceWriteError
	require.ErrorAs(t, err, &writeErr)
	assert.Equal(t, reasonTraceWriteFailed, writeErr.reason)
	assert.Contains(t, err.Error(), context.Canceled.Error())
	assert.Equal(t, 1, calls)
}

func TestPutQueryTraceRejectsAnInvalidEndpoint(t *testing.T) {
	_, err := putQueryTrace(context.Background(), "http://broker\x7f", "query-uid-123", []byte("{}"))

	var writeErr *queryTraceWriteError
	require.ErrorAs(t, err, &writeErr)
	assert.Equal(t, reasonTraceWriteFailed, writeErr.reason)
}
