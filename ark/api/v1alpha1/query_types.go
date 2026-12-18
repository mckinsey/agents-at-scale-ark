/* Copyright 2025. McKinsey & Company */

package v1alpha1

import (
	"encoding/json"
	"fmt"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
)

type QueryConditionType string

// Query condition types
const (
	// QueryCompleted indicates that the query has finished (regardless of outcome)
	QueryCompleted QueryConditionType = "Completed"
	// QueryMemoryUnavailable indicates that the query carried a conversationId
	// but no Memory backend was reachable, so conversation history was dropped.
	QueryMemoryUnavailable QueryConditionType = "MemoryUnavailable"
	// QueryMemoryDegraded indicates that a Memory backend was reachable but
	// reading the conversation history failed, so the query ran without it.
	QueryMemoryDegraded QueryConditionType = "MemoryDegraded"
	// QueryResponseTruncated indicates that status.response was shortened
	// before it was stored because it was too large for the Query object.
	QueryResponseTruncated QueryConditionType = "ResponseTruncated"
	QueryTraceStored       QueryConditionType = "TraceStored"
	QueryTeamStoppedEarly  QueryConditionType = "TeamStoppedEarly"
)

const (
	QueryTypeUser = "user"
)

// Query status phases, mirroring the status.phase enum.
const (
	QueryPhasePending       = "pending"
	QueryPhaseProvisioning  = "provisioning"
	QueryPhaseRunning       = "running"
	QueryPhaseQueued        = "queued"
	QueryPhaseInputRequired = "input-required"
	QueryPhaseDone          = "done"
	QueryPhaseError         = "error"
	QueryPhaseCanceled      = "canceled"
	QueryPhaseCancelled     = "cancelled"
)

// IsTerminalPhase reports whether a Query phase is terminal: the reconcile has
// finished and no further status write is expected.
func IsTerminalPhase(phase string) bool {
	switch phase {
	case QueryPhaseDone, QueryPhaseError, QueryPhaseCanceled, QueryPhaseCancelled:
		return true
	}
	return false
}

type QueryTarget struct {
	// +kubebuilder:validation:Required
	// +kubebuilder:validation:Enum=agent;team;model;tool
	Type string `json:"type"`
	// +kubebuilder:validation:Required
	// +kubebuilder:validation:MinLength=1
	Name string `json:"name"`
}

// QueryRef references a Query resource by name and namespace.
type QueryRef struct {
	// +kubebuilder:validation:Required
	// +kubebuilder:validation:MinLength=1
	Name string `json:"name"`
	// +kubebuilder:validation:Optional
	Namespace string `json:"namespace,omitempty"`
}

type MemoryRef struct {
	// +kubebuilder:validation:Required
	// +kubebuilder:validation:MinLength=1
	Name string `json:"name"`
	// +kubebuilder:validation:Optional
	Namespace string `json:"namespace,omitempty"`
}

type QuerySpec struct {
	// +kubebuilder:validation:Optional
	// +kubebuilder:validation:Enum=user
	// +kubebuilder:default=user
	Type string `json:"type,omitempty"`
	// +kubebuilder:validation:Required
	// +kubebuilder:pruning:PreserveUnknownFields
	// +kubebuilder:validation:Schemaless
	Input runtime.RawExtension `json:"input"`
	// +kubebuilder:validation:Optional
	// Parameters for template processing in the input field
	Parameters []Parameter `json:"parameters,omitempty"`
	// +kubebuilder:validation:Optional
	Target *QueryTarget `json:"target,omitempty"`
	// +kubebuilder:validation:Optional
	Selector *metav1.LabelSelector `json:"selector,omitempty"`
	// +kubebuilder:validation:Optional
	Memory *MemoryRef `json:"memory,omitempty"`
	// +kubebuilder:validation:Optional
	// +kubebuilder:validation:MinLength=1
	ServiceAccount string `json:"serviceAccount,omitempty"`
	// +kubebuilder:validation:Optional
	// +kubebuilder:validation:MinLength=1
	SessionId string `json:"sessionId,omitempty"`
	// +kubebuilder:validation:Optional
	// +kubebuilder:validation:MinLength=1
	// ConversationId is sent as A2A ContextID when dispatching to execution engines.
	// Engines use it for conversation threading (e.g., memory lookup, session management).
	// Deliberately unconstrained beyond MinLength: status.conversationId accepts
	// arbitrary engine-generated IDs and those are reused here for follow-up queries,
	// so any character-set or length rule added here breaks that round-trip.
	// Engines that map it to a filesystem path must validate it at the path join.
	ConversationId string `json:"conversationId,omitempty"`
	// +kubebuilder:validation:Optional
	// Time to retain Query after completion.
	// Default is resolved by the mutating webhook from ArkConfig/default
	// (spec.queryTTL), falling back to 720h when ArkConfig is absent.
	TTL *metav1.Duration `json:"ttl,omitempty"`
	// +kubebuilder:default="30m"
	// Timeout for query execution (e.g., "30s", "5m", "1h")
	Timeout *metav1.Duration `json:"timeout,omitempty"`
	// +kubebuilder:validation:Optional
	// When true, indicates intent to cancel the query
	Cancel bool `json:"cancel,omitempty"`
	// +kubebuilder:validation:Optional
	Overrides []Override `json:"overrides,omitempty"`
}

// A2AMetadata contains optional A2A protocol metadata
type A2AMetadata struct {
	// +kubebuilder:validation:Optional
	// ContextID returned by the execution engine via A2A protocol response.
	// For the completions engine this is the broker conversation UUID.
	// For named engines this is whatever context ID the engine returned.
	ContextID string `json:"contextId,omitempty"`
	// +kubebuilder:validation:Optional
	// TaskID from the A2A protocol when the target is an A2A agent and a task was created
	TaskID string `json:"taskId,omitempty"`
}

// Response defines a response from a query target.
type Response struct {
	Target  QueryTarget `json:"target,omitempty"`
	Content string      `json:"content,omitempty"`
	// Raw holds the messages of this run as a JSON array. When the TraceStored
	// condition has reason Stored, the broker keeps the full trace durably and raw
	// holds only the final answer; read the full trace with
	// GET /v1/queries/{name}/trace.
	Raw   string `json:"raw,omitempty"`
	Phase string `json:"phase,omitempty"`
	// +kubebuilder:validation:Optional
	// A2A contains optional A2A protocol metadata (contextId, taskId)
	A2A *A2AMetadata `json:"a2a,omitempty"`
}

// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:printcolumn:name="Type",type=string,JSONPath=`.spec.type`
// +kubebuilder:printcolumn:name="Phase",type=string,JSONPath=`.status.phase`
// +kubebuilder:printcolumn:name="Duration",type=string,JSONPath=`.status.duration`
// +kubebuilder:printcolumn:name="Age",type=date,JSONPath=`.metadata.creationTimestamp`

type Query struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`

	Spec   QuerySpec   `json:"spec,omitempty"`
	Status QueryStatus `json:"status,omitempty"`
}

type TokenUsage struct {
	PromptTokens     int64 `json:"promptTokens,omitempty"`
	CompletionTokens int64 `json:"completionTokens,omitempty"`
	TotalTokens      int64 `json:"totalTokens,omitempty"`
	CachedTokens     int64 `json:"cachedTokens,omitempty"`
}

type QueryStatus struct {
	// +kubebuilder:default="pending"
	// +kubebuilder:validation:Enum=pending;provisioning;running;queued;input-required;error;done;cancelled;canceled
	Phase string `json:"phase,omitempty"`
	// +kubebuilder:validation:Optional
	// Conditions represent the latest available observations of a query's state
	Conditions []metav1.Condition `json:"conditions,omitempty" patchStrategy:"merge" patchMergeKey:"type"`
	Response   *Response          `json:"response,omitempty"`
	TokenUsage TokenUsage         `json:"tokenUsage,omitempty"`
	// +kubebuilder:validation:Optional
	// +kubebuilder:validation:MinLength=1
	ConversationId string `json:"conversationId,omitempty"`
	// +kubebuilder:validation:Optional
	Duration *metav1.Duration `json:"duration,omitempty"`
}

// +kubebuilder:object:root=true
type QueryList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []Query `json:"items"`
}

// GetInputString returns the input as a string when type="user" or type is empty (default)
func (q *QuerySpec) GetInputString() (string, error) {
	if q.Type != "" && q.Type != QueryTypeUser {
		return "", fmt.Errorf("cannot get string input for type=%s, expected type=%s or empty", q.Type, QueryTypeUser)
	}

	var inputString string
	if err := json.Unmarshal(q.Input.Raw, &inputString); err != nil {
		return "", fmt.Errorf("failed to unmarshal input as string: %w", err)
	}

	return inputString, nil
}

// SetInputString sets the input as a string and updates type to "user" (or keeps it empty for default)
func (q *QuerySpec) SetInputString(input string) error {
	inputBytes, err := json.Marshal(input)
	if err != nil {
		return fmt.Errorf("failed to marshal string input: %w", err)
	}

	// Set type to QueryTypeUser if not already set, or keep empty for default behavior
	if q.Type == "" {
		q.Type = QueryTypeUser // Make it explicit
	}
	q.Input.Raw = inputBytes
	return nil
}
