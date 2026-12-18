/* Copyright 2025. McKinsey & Company */

package controller

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	logf "sigs.k8s.io/controller-runtime/pkg/log"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
	"mckinsey.com/ark/internal/common"
)

const (
	queryTraceWriteTimeout  = 5 * time.Second
	queryTraceWriteAttempts = 3
	queryTraceRetryBackoff  = 250 * time.Millisecond
	queryTraceResponseLimit = 64 * 1024
)

const (
	reasonTraceStored            = "Stored"
	reasonTraceStoredInMemory    = "StoredInMemory"
	reasonTraceNoBroker          = "NoBroker"
	reasonTraceBrokerUnsupported = "BrokerUnsupported"
	reasonTraceTooLarge          = "TraceTooLarge"
	reasonTraceWriteFailed       = "WriteFailed"
)

type queryTraceRequest struct {
	Namespace      string          `json:"namespace"`
	QueryName      string          `json:"query_name"`
	ConversationID string          `json:"conversation_id,omitempty"`
	Messages       json.RawMessage `json:"messages"`
}

type queryTraceResponse struct {
	Durable bool `json:"durable"`
}

type queryTraceWriteError struct {
	reason string
	err    error
}

func (e *queryTraceWriteError) Error() string { return e.err.Error() }

func traceMessages(query *arkv1alpha1.Query) (json.RawMessage, bool) {
	if query.Status.Response == nil {
		return nil, false
	}
	raw := strings.TrimSpace(query.Status.Response.Raw)
	if !strings.HasPrefix(raw, "[") || !json.Valid([]byte(raw)) {
		return nil, false
	}
	return json.RawMessage(raw), true
}

func (r *QueryReconciler) setConditionTraceStored(query *arkv1alpha1.Query, stored bool, reason, message string) {
	status := metav1.ConditionFalse
	if stored {
		status = metav1.ConditionTrue
	}
	meta.SetStatusCondition(&query.Status.Conditions, metav1.Condition{
		Type:               string(arkv1alpha1.QueryTraceStored),
		Status:             status,
		Reason:             reason,
		Message:            message,
		ObservedGeneration: query.Generation,
	})
}

func (r *QueryReconciler) storeQueryTrace(ctx context.Context, query *arkv1alpha1.Query) {
	log := logf.FromContext(ctx)

	messages, ok := traceMessages(query)
	if !ok {
		return
	}

	endpoint, err := r.resolveBrokerEndpoint(ctx, query.Namespace)
	if err != nil {
		log.Error(err, "failed to resolve broker endpoint for the query trace", "query", query.Name)
		r.setConditionTraceStored(query, false, reasonTraceWriteFailed, fmt.Sprintf("failed to resolve the broker endpoint: %v", err))
		return
	}
	if endpoint == "" {
		r.setConditionTraceStored(query, false, reasonTraceNoBroker,
			"no broker is configured in this namespace; the full message trace is only in status.response.raw")
		return
	}

	body, err := json.Marshal(queryTraceRequest{
		Namespace:      query.Namespace,
		QueryName:      query.Name,
		ConversationID: query.Status.ConversationId,
		Messages:       messages,
	})
	if err != nil {
		r.setConditionTraceStored(query, false, reasonTraceWriteFailed, fmt.Sprintf("failed to encode the message trace: %v", err))
		return
	}

	writeCtx, cancel := context.WithTimeout(ctx, queryTraceWriteTimeout)
	defer cancel()
	durable, err := putQueryTrace(writeCtx, endpoint, string(query.UID), body)
	if err != nil {
		reason := reasonTraceWriteFailed
		var writeErr *queryTraceWriteError
		if errors.As(err, &writeErr) {
			reason = writeErr.reason
		}
		log.Error(err, "failed to store the query trace in the broker", "query", query.Name, "reason", reason)
		r.setConditionTraceStored(query, false, reason, fmt.Sprintf("the broker did not store the message trace: %v", err))
		return
	}

	if !durable {
		r.setConditionTraceStored(query, true, reasonTraceStoredInMemory,
			fmt.Sprintf("the full message trace (%d bytes) is stored in the broker, which keeps it in memory only; status.response.raw keeps its messages", len(messages)))
		return
	}
	r.setConditionTraceStored(query, true, reasonTraceStored,
		fmt.Sprintf("the full message trace (%d bytes) is stored durably in the broker; status.response.raw holds only the final answer", len(messages)))
	answerOnly := *query.Status.Response
	answerOnly.Raw = buildFallbackRaw(answerOnly.Content)
	query.Status.Response = &answerOnly
}

func putQueryTrace(ctx context.Context, endpoint, queryUID string, body []byte) (bool, error) {
	requestURL := strings.TrimSuffix(endpoint, "/") + fmt.Sprintf(common.QueryTraceEndpointFmt, url.PathEscape(queryUID))
	httpClient := common.NewHTTPClientWithLogging()

	var lastErr error
	for attempt := 0; attempt < queryTraceWriteAttempts; attempt++ {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return false, &queryTraceWriteError{reason: reasonTraceWriteFailed, err: fmt.Errorf("%w (last error: %v)", ctx.Err(), lastErr)}
			case <-time.After(queryTraceRetryBackoff << (attempt - 1)):
			}
		}

		req, err := http.NewRequestWithContext(ctx, http.MethodPut, requestURL, bytes.NewReader(body))
		if err != nil {
			return false, &queryTraceWriteError{reason: reasonTraceWriteFailed, err: err}
		}
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("User-Agent", "ark-controller/1.0")

		resp, err := httpClient.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		var stored queryTraceResponse
		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			_ = json.NewDecoder(io.LimitReader(resp.Body, queryTraceResponseLimit)).Decode(&stored)
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()

		switch {
		case resp.StatusCode >= 200 && resp.StatusCode < 300:
			return stored.Durable, nil
		case resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusMethodNotAllowed:
			return false, &queryTraceWriteError{reason: reasonTraceBrokerUnsupported, err: fmt.Errorf("broker returned HTTP %d; it does not support query traces", resp.StatusCode)}
		case resp.StatusCode == http.StatusRequestEntityTooLarge:
			return false, &queryTraceWriteError{reason: reasonTraceTooLarge, err: fmt.Errorf("broker returned HTTP 413 for a %d byte trace", len(body))}
		case resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500:
			lastErr = fmt.Errorf("broker returned HTTP %d", resp.StatusCode)
		default:
			return false, &queryTraceWriteError{reason: reasonTraceWriteFailed, err: fmt.Errorf("broker returned HTTP %d", resp.StatusCode)}
		}
	}
	return false, &queryTraceWriteError{reason: reasonTraceWriteFailed, err: fmt.Errorf("gave up after %d attempts: %w", queryTraceWriteAttempts, lastErr)}
}

func (r *QueryReconciler) deleteBrokerQueryTrace(ctx context.Context, query *arkv1alpha1.Query) error {
	return r.deleteBrokerQueryResource(ctx, query, common.QueryTraceEndpointFmt, "query trace", string(query.UID))
}
