/* Copyright 2025. McKinsey & Company */

package controller

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"
	"sigs.k8s.io/controller-runtime/pkg/client/interceptor"
	logf "sigs.k8s.io/controller-runtime/pkg/log"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
	eventingconfig "mckinsey.com/ark/internal/eventing/config"
	telemetryconfig "mckinsey.com/ark/internal/telemetry/config"
)

var queriesResource = schema.GroupResource{Group: "ark.mckinsey.com", Resource: "queries"}

func etcdTooLargeErr() error {
	return apierrors.NewInternalError(errors.New("etcdserver: request is too large"))
}

func grpcTooLargeErr() error {
	return apierrors.NewInternalError(errors.New("rpc error: code = ResourceExhausted desc = trying to send message larger than max (2116075 vs. 2097152)"))
}

func toolTrace(toolResultBytes, calls int) string {
	messages := []map[string]any{}
	for i := 0; i < calls; i++ {
		messages = append(messages,
			map[string]any{"role": "assistant", "content": "", "tool_calls": []any{map[string]any{
				"id": "call", "type": "function", "function": map[string]any{"name": "get-catalog", "arguments": "{}"},
			}}},
			map[string]any{"role": "tool", "tool_call_id": "call", "content": strings.Repeat("x", toolResultBytes)},
		)
	}
	messages = append(messages, map[string]any{"role": "assistant", "content": "final answer"})
	raw, _ := json.Marshal(messages)
	return string(raw)
}

func parseMessages(t *testing.T, raw string) []map[string]any {
	t.Helper()
	var messages []map[string]any
	require.NoError(t, json.Unmarshal([]byte(raw), &messages), "raw must stay a valid JSON array")
	return messages
}

func TestBoundResponseLeavesSmallResponsesAlone(t *testing.T) {
	response := &arkv1alpha1.Response{Content: "answer", Raw: toolTrace(100, 1)}

	bounded, shortened := boundResponse(response, DefaultMaxQueryResponseBytes)

	assert.False(t, shortened)
	assert.Same(t, response, bounded)
}

func TestBoundResponseIsDisabledByZeroLimit(t *testing.T) {
	response := &arkv1alpha1.Response{Content: "answer", Raw: toolTrace(200_000, 4)}

	bounded, shortened := boundResponse(response, 0)

	assert.False(t, shortened)
	assert.Same(t, response, bounded)
}

func TestBoundResponseShortensMessagesAndKeepsStructure(t *testing.T) {
	response := &arkv1alpha1.Response{Content: "final answer", Raw: toolTrace(200_000, 2), Phase: statusDone}

	bounded, shortened := boundResponse(response, 64*1024)

	require.True(t, shortened)
	assert.LessOrEqual(t, responseSize(bounded), 64*1024)
	assert.Equal(t, "final answer", bounded.Content)
	assert.Equal(t, statusDone, bounded.Phase)
	messages := parseMessages(t, bounded.Raw)
	require.Len(t, messages, 5)
	assert.Equal(t, "assistant", messages[0]["role"])
	assert.NotEmpty(t, messages[0]["tool_calls"])
	assert.Equal(t, "tool", messages[1]["role"])
	assert.Equal(t, "call", messages[1]["tool_call_id"])
	assert.Contains(t, messages[1]["content"], "[truncated by Ark: kept 4096 of 200000 bytes]")
	assert.Equal(t, "final answer", messages[4]["content"])
	assert.NotSame(t, response, bounded, "the caller's response must not be modified")
}

func TestBoundResponseFallsBackToTheAnswerWhenMessagesStillDoNotFit(t *testing.T) {
	response := &arkv1alpha1.Response{Content: "final answer", Raw: toolTrace(10_000, 200)}

	bounded, shortened := boundResponse(response, 64*1024)

	require.True(t, shortened)
	assert.Equal(t, buildFallbackRaw("final answer"), bounded.Raw)
	assert.LessOrEqual(t, responseSize(bounded), 64*1024)
}

func TestBoundResponseFallsBackWhenRawIsNotAMessageArray(t *testing.T) {
	response := &arkv1alpha1.Response{Content: "final answer", Raw: `{"not":"an array"}` + strings.Repeat(" ", 100_000)}

	bounded, shortened := boundResponse(response, 64*1024)

	require.True(t, shortened)
	assert.Equal(t, buildFallbackRaw("final answer"), bounded.Raw)
}

func TestBoundResponseShortensAnOversizedAnswer(t *testing.T) {
	response := &arkv1alpha1.Response{Content: strings.Repeat("a", 200_000)}

	bounded, shortened := boundResponse(response, 64*1024)

	require.True(t, shortened)
	assert.LessOrEqual(t, responseSize(bounded), 64*1024)
	assert.Contains(t, bounded.Content, "[truncated by Ark: kept 32768 of 200000 bytes]")
	assert.Empty(t, bounded.Raw, "a raw that already fits is left as is")
}

func TestBoundResponseKeepsTheAnswerOnlyFallbackUnderTheLimit(t *testing.T) {
	for name, char := range map[string]string{"plain": "a", "html": "<", "newlines": "\n", "multibyte": "é"} {
		t.Run(name, func(t *testing.T) {
			content := strings.Repeat(char, 600*1024)
			response := &arkv1alpha1.Response{Content: content, Raw: buildFallbackRaw(content)}

			bounded, shortened := boundResponse(response, DefaultMaxQueryResponseBytes)

			require.True(t, shortened)
			assert.LessOrEqual(t, responseSize(bounded), DefaultMaxQueryResponseBytes)
			assert.Contains(t, bounded.Content, "[truncated by Ark: kept ")
			assert.True(t, utf8.ValidString(bounded.Content))
			assert.Equal(t, buildFallbackRaw(bounded.Content), bounded.Raw)
		})
	}
}

func TestBoundResponseKeepsTheFullAnswerWhenOnlyTheTraceIsTooLarge(t *testing.T) {
	content := strings.Repeat("a", 40*1024)
	response := &arkv1alpha1.Response{Content: content, Raw: toolTrace(10_000, 200)}

	bounded, shortened := boundResponse(response, 128*1024)

	require.True(t, shortened)
	assert.Equal(t, content, bounded.Content)
	assert.Equal(t, buildFallbackRaw(content), bounded.Raw)
}

func TestFitAnswerOnlyReturnsAnEmptyAnswerWhenNothingFits(t *testing.T) {
	content, raw := fitAnswerOnly(strings.Repeat("a", 1000), 10)

	assert.Equal(t, truncateText(strings.Repeat("a", 1000), 0), content)
	assert.Equal(t, buildFallbackRaw(content), raw)
}

func TestTruncateTextKeepsUTF8Valid(t *testing.T) {
	text := strings.Repeat("é", 10)

	truncated := truncateText(text, 5)

	assert.True(t, utf8.ValidString(truncated))
	assert.True(t, strings.HasPrefix(truncated, "éé"))
	assert.Contains(t, truncated, "kept 4 of 20 bytes")
}

func TestIsObjectTooLargeErr(t *testing.T) {
	assert.True(t, isObjectTooLargeErr(etcdTooLargeErr()))
	assert.True(t, isObjectTooLargeErr(grpcTooLargeErr()))
	assert.True(t, isObjectTooLargeErr(apierrors.NewRequestEntityTooLargeError("limit is 3145728")))
	assert.False(t, isObjectTooLargeErr(apierrors.NewConflict(queriesResource, "q", errors.New("stale"))))
	assert.False(t, isObjectTooLargeErr(apierrors.NewInternalError(errors.New("etcd leader changed"))))
	assert.False(t, isObjectTooLargeErr(nil))
}

func TestIsRetriableStatusUpdateErrSkipsSizeErrors(t *testing.T) {
	assert.False(t, isRetriableStatusUpdateErr(etcdTooLargeErr()))
	assert.False(t, isRetriableStatusUpdateErr(grpcTooLargeErr()))
	assert.True(t, isRetriableStatusUpdateErr(apierrors.NewInternalError(errors.New("etcd leader changed"))))
}

type sizeLimitedStatusWriter struct {
	rawLimit       int
	rejectAlways   bool
	acceptOnly     string
	attempts       int
	persistedPhase string
}

func (w *sizeLimitedStatusWriter) build(t *testing.T, q *arkv1alpha1.Query) client.Client {
	t.Helper()
	return fake.NewClientBuilder().WithScheme(newTestScheme()).
		WithObjects(q).
		WithStatusSubresource(&arkv1alpha1.Query{}).
		WithInterceptorFuncs(interceptor.Funcs{
			SubResourceUpdate: func(ctx context.Context, cl client.Client, sub string, obj client.Object, opts ...client.SubResourceUpdateOption) error {
				w.attempts++
				query := obj.(*arkv1alpha1.Query)
				tooLarge := query.Status.Response != nil && len(query.Status.Response.Raw) > w.rawLimit
				if w.acceptOnly != "" {
					tooLarge = query.Status.Phase != w.acceptOnly
				}
				if w.rejectAlways || tooLarge {
					return grpcTooLargeErr()
				}
				w.persistedPhase = query.Status.Phase
				return cl.Status().Update(ctx, obj, opts...)
			},
		}).Build()
}

func runningQueryWithResponse(raw string) *arkv1alpha1.Query {
	q := newRetryTestQuery()
	q.Status.Response = &arkv1alpha1.Response{
		Target:  arkv1alpha1.QueryTarget{Type: "agent", Name: "catalog"},
		Content: "final answer",
		Raw:     raw,
		Phase:   statusDone,
	}
	return q
}

func getQuery(t *testing.T, c client.Client) arkv1alpha1.Query {
	t.Helper()
	var got arkv1alpha1.Query
	require.NoError(t, c.Get(context.Background(), types.NamespacedName{Name: "retry-q", Namespace: "default"}, &got))
	return got
}

func TestPersistTerminalResultBoundsTheResponseBeforeWriting(t *testing.T) {
	q := runningQueryWithResponse(toolTrace(200_000, 8))
	writer := &sizeLimitedStatusWriter{rawLimit: 1 << 30}
	c := writer.build(t, q)
	r := &QueryReconciler{Client: c, Scheme: c.Scheme(), MaxQueryResponseBytes: 64 * 1024}

	require.NoError(t, r.persistTerminalResult(context.Background(), q, statusDone, &metav1.Duration{}))

	got := getQuery(t, c)
	assert.Equal(t, 1, writer.attempts)
	assert.Equal(t, statusDone, got.Status.Phase)
	assert.Equal(t, "final answer", got.Status.Response.Content)
	assert.LessOrEqual(t, responseSize(got.Status.Response), 64*1024)
	cond := meta.FindStatusCondition(got.Status.Conditions, string(arkv1alpha1.QueryResponseTruncated))
	require.NotNil(t, cond)
	assert.Equal(t, metav1.ConditionTrue, cond.Status)
	assert.Equal(t, reasonResponseTooLarge, cond.Reason)
	assert.Contains(t, cond.Message, "shortened from")
}

func TestPersistTerminalResultStoresTheAnswerOnlyWhenTheServerRejectsTheTrace(t *testing.T) {
	q := runningQueryWithResponse(toolTrace(200_000, 8))
	writer := &sizeLimitedStatusWriter{rawLimit: 1024}
	c := writer.build(t, q)
	r := &QueryReconciler{Client: c, Scheme: c.Scheme()}

	require.NoError(t, r.persistTerminalResult(context.Background(), q, statusDone, &metav1.Duration{}))

	got := getQuery(t, c)
	assert.Equal(t, 2, writer.attempts, "the rejected write must not be retried as is")
	assert.Equal(t, statusDone, got.Status.Phase)
	assert.Equal(t, "final answer", got.Status.Response.Content)
	assert.Equal(t, buildFallbackRaw("final answer"), got.Status.Response.Raw)
	cond := meta.FindStatusCondition(got.Status.Conditions, string(arkv1alpha1.QueryResponseTruncated))
	require.NotNil(t, cond)
	assert.Equal(t, reasonResponseRejectedBySize, cond.Reason)
	completed := meta.FindStatusCondition(got.Status.Conditions, string(arkv1alpha1.QueryCompleted))
	require.NotNil(t, completed)
	assert.Equal(t, metav1.ConditionTrue, completed.Status)
}

func TestPersistTerminalResultFinishesAsErrorWhenEveryWriteIsRejected(t *testing.T) {
	q := runningQueryWithResponse(toolTrace(200_000, 8))
	writer := &sizeLimitedStatusWriter{rejectAlways: true}
	c := writer.build(t, q)
	r := &QueryReconciler{Client: c, Scheme: c.Scheme()}

	err := r.persistTerminalResult(context.Background(), q, statusDone, &metav1.Duration{})

	assert.True(t, isObjectTooLargeErr(err), "the last rejection is reported to the caller")
	assert.Equal(t, 3, writer.attempts, "one write per fallback step, never a retry loop")
	assert.Equal(t, statusError, q.Status.Phase)
	assert.Equal(t, "Query result is too large to store in the Query object", q.Status.Response.Content)
}

func TestPersistTerminalResultFinishesAsErrorAfterTwoRejections(t *testing.T) {
	q := runningQueryWithResponse(toolTrace(200_000, 8))
	writer := &sizeLimitedStatusWriter{acceptOnly: statusError}
	c := writer.build(t, q)
	r := &QueryReconciler{Client: c, Scheme: c.Scheme()}

	require.NoError(t, r.persistTerminalResult(context.Background(), q, statusDone, &metav1.Duration{}))

	got := getQuery(t, c)
	assert.Equal(t, 3, writer.attempts)
	assert.Equal(t, statusError, got.Status.Phase)
	assert.Equal(t, statusError, writer.persistedPhase)
	assert.Equal(t, "Query result is too large to store in the Query object", got.Status.Response.Content)
	completed := meta.FindStatusCondition(got.Status.Conditions, string(arkv1alpha1.QueryCompleted))
	require.NotNil(t, completed)
	assert.Equal(t, "QueryErrored", completed.Reason)
}

func TestPersistTerminalResultReturnsOtherErrorsUntouched(t *testing.T) {
	q := runningQueryWithResponse(toolTrace(10, 1))
	attempts := 0
	c := fake.NewClientBuilder().WithScheme(newTestScheme()).
		WithObjects(q).
		WithStatusSubresource(&arkv1alpha1.Query{}).
		WithInterceptorFuncs(interceptor.Funcs{
			SubResourceUpdate: func(_ context.Context, _ client.Client, _ string, _ client.Object, _ ...client.SubResourceUpdateOption) error {
				attempts++
				return apierrors.NewForbidden(queriesResource, "retry-q", errors.New("denied"))
			},
		}).Build()
	r := &QueryReconciler{Client: c, Scheme: c.Scheme(), MaxQueryResponseBytes: DefaultMaxQueryResponseBytes}

	err := r.persistTerminalResult(context.Background(), q, statusDone, &metav1.Duration{})

	assert.True(t, apierrors.IsForbidden(err))
	assert.Equal(t, 1, attempts)
	assert.Equal(t, "final answer", q.Status.Response.Content, "a non-size failure must not change the response")
}

func TestResponseSizeOfNilResponseIsZero(t *testing.T) {
	assert.Equal(t, 0, responseSize(nil))
}

func TestTruncateUTF8LeavesShortStringsAlone(t *testing.T) {
	assert.Equal(t, "short", truncateUTF8("short", 10))
}

func a2aReplyServer(t *testing.T, reply string) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		var request map[string]any
		require.NoError(t, json.NewDecoder(req.Body).Decode(&request))
		w.Header().Set("Content-Type", "application/json")
		require.NoError(t, json.NewEncoder(w).Encode(map[string]any{
			"jsonrpc": "2.0",
			"id":      request["id"],
			"result": map[string]any{
				"kind":      "message",
				"role":      "agent",
				"messageId": "reply-1",
				"parts":     []map[string]any{{"kind": "text", "text": reply}},
			},
		}))
	}))
	t.Cleanup(server.Close)
	return server
}

func dispatchTestQuery() *arkv1alpha1.Query {
	q := newRetryTestQuery()
	q.Spec.Target = &arkv1alpha1.QueryTarget{Type: targetTypeTeam, Name: "t"}
	return q
}

func TestHandleQueryDispatchPersistsTheBoundedResponse(t *testing.T) {
	server := a2aReplyServer(t, strings.Repeat("a", 200_000))
	q := dispatchTestQuery()
	c := fake.NewClientBuilder().WithScheme(newTestScheme()).
		WithObjects(q).
		WithStatusSubresource(&arkv1alpha1.Query{}).Build()
	r := &QueryReconciler{
		Client:                c,
		Scheme:                c.Scheme(),
		CompletionsAddr:       server.URL,
		MaxQueryResponseBytes: 64 * 1024,
		Telemetry:             telemetryconfig.NewProvider(context.Background(), nil),
		Eventing:              eventingconfig.NewProviderWithClient(context.Background(), nil),
	}
	_, span := r.Telemetry.Tracer().Start(context.Background(), "test")

	require.NoError(t, r.handleQueryDispatch(context.Background(), q, span, c))

	got := getQuery(t, c)
	assert.Equal(t, statusDone, got.Status.Phase)
	assert.Contains(t, got.Status.Response.Content, "of 200000 bytes]")
	assert.Equal(t, buildFallbackRaw(got.Status.Response.Content), got.Status.Response.Raw)
	assert.LessOrEqual(t, responseSize(got.Status.Response), 64*1024)
	cond := meta.FindStatusCondition(got.Status.Conditions, string(arkv1alpha1.QueryResponseTruncated))
	require.NotNil(t, cond)
	assert.Equal(t, reasonResponseTooLarge, cond.Reason)
}

func TestHandleQueryDispatchLogsButDoesNotFailWhenTheResultCannotBePersisted(t *testing.T) {
	server := a2aReplyServer(t, "final answer")
	q := dispatchTestQuery()
	c := fake.NewClientBuilder().WithScheme(newTestScheme()).
		WithObjects(q).
		WithStatusSubresource(&arkv1alpha1.Query{}).
		WithInterceptorFuncs(interceptor.Funcs{
			SubResourceUpdate: func(_ context.Context, _ client.Client, _ string, _ client.Object, _ ...client.SubResourceUpdateOption) error {
				return apierrors.NewForbidden(queriesResource, "retry-q", errors.New("denied"))
			},
		}).Build()
	r := &QueryReconciler{
		Client:          c,
		Scheme:          c.Scheme(),
		CompletionsAddr: server.URL,
		Telemetry:       telemetryconfig.NewProvider(context.Background(), nil),
		Eventing:        eventingconfig.NewProviderWithClient(context.Background(), nil),
	}
	logger, lines := newCapturingLogger()
	ctx := logf.IntoContext(context.Background(), logger)
	_, span := r.Telemetry.Tracer().Start(ctx, "test")

	require.NoError(t, r.handleQueryDispatch(ctx, q, span, c))

	assert.Equal(t, "final answer", q.Status.Response.Content)
	assert.Contains(t, strings.Join(*lines, "\n"), "failed to persist terminal query status")
}
