/* Copyright 2025. McKinsey & Company */

package registry

import (
	"fmt"
	"testing"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
	"mckinsey.com/ark/internal/storage"
)

var errWrappedLockTimeout = fmt.Errorf("failed to update resource: %w", storage.ErrWriteLockTimeout)

func assertRetryable(t *testing.T, err error) {
	t.Helper()
	if !apierrors.IsServerTimeout(err) {
		t.Fatalf("error = %v; want a ServerTimeout", err)
	}
	if delay, ok := apierrors.SuggestsClientDelay(err); !ok || delay != 1 {
		t.Fatalf("retry-after = %d (%v); want 1 second so clients retry", delay, ok)
	}
}

func TestHandleUpdateError_LockTimeoutTellsClientToRetry(t *testing.T) {
	cfg := ResourceConfig{Kind: "Agent", Resource: "agents", SingularName: "agent"}
	for _, op := range []string{"update", "update_status", "delete"} {
		assertRetryable(t, handleUpdateError(errWrappedLockTimeout, cfg, op, "a", time.Now()))
	}
}

func TestGenericStorage_Create_LockTimeoutTellsClientToRetry(t *testing.T) {
	t.Parallel()
	gs := newCollidingStorage(&collidingCreateBackend{mockBackend: newMockBackend(), fatalErr: errWrappedLockTimeout})
	agent := &arkv1alpha1.Agent{}
	agent.Name = "locked"

	_, err := gs.Create(contextWithNamespace(testNS()), agent, nil, &metav1.CreateOptions{})
	assertRetryable(t, err)
}

func TestGenericStorage_Create_GenerateNameLockTimeoutTellsClientToRetry(t *testing.T) {
	t.Parallel()
	backend := &collidingCreateBackend{mockBackend: newMockBackend(), fatalErr: errWrappedLockTimeout}
	gs := newCollidingStorage(backend)

	_, err := gs.Create(contextWithNamespace(testNS()), generateNameAgent(), nil, &metav1.CreateOptions{})
	assertRetryable(t, err)
	if backend.creates != 1 {
		t.Errorf("backend creates = %d, want 1", backend.creates)
	}
}

var _ runtime.Object = &arkv1alpha1.Agent{}
