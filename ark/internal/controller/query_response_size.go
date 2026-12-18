/* Copyright 2025. McKinsey & Company */

package controller

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"unicode/utf8"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	logf "sigs.k8s.io/controller-runtime/pkg/log"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
)

// DefaultMaxQueryResponseBytes is the default bound on status.response raw
// plus content stored in a Query.
const DefaultMaxQueryResponseBytes = 512 * 1024

const truncatedMessageBytes = 4 * 1024

const (
	reasonResponseTooLarge       = "ResponseTooLarge"
	reasonResponseRejectedBySize = "ResponseRejectedBySize"
)

func responseSize(response *arkv1alpha1.Response) int {
	if response == nil {
		return 0
	}
	return len(response.Raw) + len(response.Content)
}

func truncateUTF8(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}

func truncationMarker(kept, total int) string {
	return fmt.Sprintf("\n…[truncated by Ark: kept %d of %d bytes]", kept, total)
}

func truncateText(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	kept := truncateUTF8(s, maxBytes)
	return kept + truncationMarker(len(kept), len(s))
}

func shortenRawMessages(raw string) (string, bool) {
	var messages []map[string]any
	if err := json.Unmarshal([]byte(raw), &messages); err != nil || len(messages) == 0 {
		return "", false
	}
	for i := range messages[:len(messages)-1] {
		if content, ok := messages[i]["content"].(string); ok {
			messages[i]["content"] = truncateText(content, truncatedMessageBytes)
		}
	}
	shortened, err := json.Marshal(messages)
	if err != nil {
		return "", false
	}
	return string(shortened), true
}

func boundResponse(response *arkv1alpha1.Response, maxBytes int) (*arkv1alpha1.Response, bool) {
	if response == nil || maxBytes <= 0 || responseSize(response) <= maxBytes {
		return response, false
	}
	bounded := *response
	bounded.Content = truncateText(bounded.Content, maxBytes/2)
	rawBudget := maxBytes - len(bounded.Content)

	if len(bounded.Raw) > rawBudget {
		if shortened, ok := shortenRawMessages(bounded.Raw); ok && len(shortened) <= rawBudget {
			bounded.Raw = shortened
		} else {
			bounded.Content, bounded.Raw = fitAnswerOnly(response.Content, maxBytes)
		}
	}
	return &bounded, true
}

func fitAnswerOnly(content string, maxBytes int) (string, string) {
	fits := func(c string) bool {
		return len(c)+len(buildFallbackRaw(c)) <= maxBytes
	}
	if fits(content) {
		return content, buildFallbackRaw(content)
	}
	lo, hi := 0, min(len(content), maxBytes)
	for lo < hi {
		mid := (lo + hi + 1) / 2
		if fits(truncateText(content, mid)) {
			lo = mid
		} else {
			hi = mid - 1
		}
	}
	kept := truncateText(content, lo)
	return kept, buildFallbackRaw(kept)
}

func isObjectTooLargeErr(err error) bool {
	if err == nil {
		return false
	}
	if apierrors.IsRequestEntityTooLargeError(err) {
		return true
	}
	msg := err.Error()
	return strings.Contains(msg, "request is too large") ||
		strings.Contains(msg, "ResourceExhausted") ||
		strings.Contains(msg, "larger than max")
}

func (r *QueryReconciler) setConditionResponseTruncated(query *arkv1alpha1.Query, reason, message string) {
	meta.SetStatusCondition(&query.Status.Conditions, metav1.Condition{
		Type:               string(arkv1alpha1.QueryResponseTruncated),
		Status:             metav1.ConditionTrue,
		Reason:             reason,
		Message:            message,
		ObservedGeneration: query.Generation,
	})
}

func (r *QueryReconciler) persistTerminalResult(ctx context.Context, obj *arkv1alpha1.Query, queryStatus string, duration *metav1.Duration) error {
	log := logf.FromContext(ctx)
	limit := r.MaxQueryResponseBytes

	original := responseSize(obj.Status.Response)
	if bounded, shortened := boundResponse(obj.Status.Response, limit); shortened {
		obj.Status.Response = bounded
		r.setConditionResponseTruncated(obj, reasonResponseTooLarge, fmt.Sprintf(
			"status.response was shortened from %d to %d bytes to stay under the controller limit of %d bytes; large message contents were cut",
			original, responseSize(bounded), limit))
		log.Info("shortened query response before storing it", "query", obj.Name, "originalBytes", original, "storedBytes", responseSize(bounded))
	}

	err := r.updateStatusWithDuration(ctx, obj, queryStatus, duration)
	if !isObjectTooLargeErr(err) {
		return err
	}

	log.Info("API server rejected the query status as too large; storing the final answer only", "query", obj.Name, "error", err.Error())
	if obj.Status.Response != nil {
		answerOnly := *obj.Status.Response
		answerOnly.Raw = buildFallbackRaw(answerOnly.Content)
		obj.Status.Response = &answerOnly
	}
	r.setConditionResponseTruncated(obj, reasonResponseRejectedBySize,
		"the API server rejected the query status as too large; status.response.raw holds the final answer only")
	err = r.updateStatusWithDuration(ctx, obj, queryStatus, duration)
	if !isObjectTooLargeErr(err) {
		return err
	}

	log.Info("API server rejected the query status again; finishing the query without its response", "query", obj.Name, "error", err.Error())
	target := arkv1alpha1.QueryTarget{}
	if obj.Status.Response != nil {
		target = obj.Status.Response.Target
	}
	message := "Query result is too large to store in the Query object"
	obj.Status.Response = &arkv1alpha1.Response{Target: target, Content: message, Raw: buildFallbackRaw(message), Phase: statusError}
	r.setConditionResponseTruncated(obj, reasonResponseRejectedBySize,
		"the API server rejected the query status as too large even without its message trace; the response was dropped")
	return r.updateStatusWithDuration(ctx, obj, statusError, duration)
}
