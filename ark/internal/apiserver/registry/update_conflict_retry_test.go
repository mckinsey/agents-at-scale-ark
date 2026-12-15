/* Copyright 2025. McKinsey & Company */

package registry

import (
	"context"
	"errors"
	"strconv"
	"testing"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
	"mckinsey.com/ark/internal/storage"
)

const (
	retryAgentKey = "Agent/default/test-agent"
	retryStartRV  = 100
	retryTrue     = "true"
)

type racingBackend struct {
	*mockBackend
	races        int
	deleteOnRace bool
	updateErr    error
	updates      int
}

func (b *racingBackend) Update(ctx context.Context, kind, namespace, name string, obj runtime.Object) error {
	b.updates++
	key := b.key(kind, namespace, name)
	if b.updateErr != nil {
		return b.updateErr
	}
	if b.updates <= b.races {
		if b.deleteOnRace {
			delete(b.objects, key)
			return storage.ErrConflict
		}
		winner := b.objects[key].(*arkv1alpha1.Agent).DeepCopy()
		winner.ResourceVersion = nextRV(winner.ResourceVersion)
		winner.Labels = map[string]string{"racer": strconv.Itoa(b.updates)}
		b.objects[key] = winner
	}
	stored, ok := b.objects[key].(*arkv1alpha1.Agent)
	if !ok {
		return storage.ErrNotFound
	}
	if stored.ResourceVersion != obj.(*arkv1alpha1.Agent).ResourceVersion {
		return storage.ErrConflict
	}
	next := obj.(*arkv1alpha1.Agent).DeepCopy()
	next.ResourceVersion = nextRV(next.ResourceVersion)
	b.objects[key] = next
	return nil
}

func (b *racingBackend) UpdateStatus(ctx context.Context, kind, namespace, name string, obj runtime.Object) error {
	return b.Update(ctx, kind, namespace, name, obj)
}

func nextRV(rv string) string {
	n, _ := strconv.Atoi(rv)
	return strconv.Itoa(n + 1)
}

type patchObjectInfo struct {
	apply func(*arkv1alpha1.Agent)
	calls int
}

func (p *patchObjectInfo) UpdatedObject(ctx context.Context, old runtime.Object) (runtime.Object, error) {
	p.calls++
	agent := old.(*arkv1alpha1.Agent).DeepCopy()
	p.apply(agent)
	return agent, nil
}

func (p *patchObjectInfo) Preconditions() *metav1.Preconditions {
	return nil
}

func annotationPatch() *patchObjectInfo {
	return &patchObjectInfo{apply: func(a *arkv1alpha1.Agent) {
		if a.Annotations == nil {
			a.Annotations = map[string]string{}
		}
		a.Annotations["patched"] = retryTrue
	}}
}

func statusPatch() *patchObjectInfo {
	return &patchObjectInfo{apply: func(a *arkv1alpha1.Agent) {
		a.Status.Conditions = []metav1.Condition{{Type: "Ready", Status: metav1.ConditionTrue}}
	}}
}

func seedRacingAgent(backend *racingBackend) {
	agent := &arkv1alpha1.Agent{}
	agent.Name = testAgentName
	agent.Namespace = testNS()
	agent.ResourceVersion = strconv.Itoa(retryStartRV)
	backend.objects[retryAgentKey] = agent
}

func agentConfig() ResourceConfig {
	return ResourceConfig{
		Kind:         "Agent",
		Resource:     "agents",
		SingularName: "agent",
		NewFunc:      func() runtime.Object { return &arkv1alpha1.Agent{} },
		NewListFunc:  func() runtime.Object { return &arkv1alpha1.AgentList{} },
	}
}

func newRacingStorage(races int) (*GenericStorage, *racingBackend) {
	return newRacingStorageWithConfig(races, agentConfig())
}

func newRacingStorageWithConfig(races int, cfg ResourceConfig) (*GenericStorage, *racingBackend) {
	backend := &racingBackend{mockBackend: newMockBackend(), races: races}
	seedRacingAgent(backend)
	return NewGenericStorage(backend, &mockConverter{}, cfg, nil), backend
}

func newRacingStatusStorage(races int) (*StatusStorage, *racingBackend) {
	return newRacingStatusStorageWithConfig(races, agentConfig())
}

func newRacingStatusStorageWithConfig(races int, cfg ResourceConfig) (*StatusStorage, *racingBackend) {
	backend := &racingBackend{mockBackend: newMockBackend(), races: races}
	seedRacingAgent(backend)
	return NewStatusStorage(backend, &mockConverter{}, cfg), backend
}

func shortTimeoutConfig() ResourceConfig {
	cfg := agentConfig()
	cfg.StorageTimeout = shortStorageTimeout
	return cfg
}

func TestGenericStorage_Update_RetriesPatchOnConflict(t *testing.T) {
	t.Parallel()
	gs, backend := newRacingStorage(1)
	ctx := contextWithNamespace(testNS())
	patch := annotationPatch()

	if _, _, err := gs.Update(ctx, testAgentName, patch, nil, nil, false, &metav1.UpdateOptions{}); err != nil {
		t.Fatalf("Update() should have retried past the conflict, got %v", err)
	}

	if backend.updates != 2 {
		t.Errorf("backend updates = %d, want 2", backend.updates)
	}
	if patch.calls != 2 {
		t.Errorf("patch applications = %d, want 2", patch.calls)
	}
	stored := backend.objects[retryAgentKey].(*arkv1alpha1.Agent)
	if stored.Annotations["patched"] != retryTrue {
		t.Errorf("patch missing from stored object: %v", stored.Annotations)
	}
	if stored.Labels["racer"] != "1" {
		t.Errorf("winner's write was lost: %v", stored.Labels)
	}
	if stored.ResourceVersion != "102" {
		t.Errorf("resourceVersion = %s, want 102", stored.ResourceVersion)
	}
}

const shortStorageTimeout = 50 * time.Millisecond

func TestGenericStorage_Update_RetriesUntilTheDeadline(t *testing.T) {
	t.Parallel()
	gs, backend := newRacingStorageWithConfig(1<<30, shortTimeoutConfig())
	ctx := contextWithNamespace(testNS())

	_, _, err := gs.Update(ctx, testAgentName, annotationPatch(), nil, nil, false, &metav1.UpdateOptions{})
	if !apierrors.IsConflict(err) {
		t.Fatalf("expected Conflict once the deadline passes, got %v", err)
	}
	if backend.updates < 3 {
		t.Errorf("backend updates = %d, want several attempts before the deadline", backend.updates)
	}
}

func TestGenericStorage_Update_PinnedResourceVersionIsNotRetried(t *testing.T) {
	t.Parallel()
	gs, backend := newRacingStorage(1)
	ctx := contextWithNamespace(testNS())

	pinned := backend.objects[retryAgentKey].(*arkv1alpha1.Agent).DeepCopy()
	pinned.Annotations = map[string]string{"put": retryTrue}

	_, _, err := gs.Update(ctx, testAgentName, &simpleUpdatedObjectInfo{obj: pinned}, nil, nil, false, &metav1.UpdateOptions{})
	if !apierrors.IsConflict(err) {
		t.Fatalf("expected Conflict for a caller that pinned the resourceVersion, got %v", err)
	}
	if backend.updates != 1 {
		t.Errorf("backend updates = %d, want 1", backend.updates)
	}
	stored := backend.objects[retryAgentKey].(*arkv1alpha1.Agent)
	if stored.Annotations["put"] == retryTrue {
		t.Error("stale PUT must not overwrite the winner")
	}
}

func TestGenericStorage_Update_ReportsNotFoundWhenDeletedDuringRetry(t *testing.T) {
	t.Parallel()
	gs, backend := newRacingStorage(1)
	backend.deleteOnRace = true
	ctx := contextWithNamespace(testNS())

	_, _, err := gs.Update(ctx, testAgentName, annotationPatch(), nil, nil, false, &metav1.UpdateOptions{})
	if !apierrors.IsNotFound(err) {
		t.Fatalf("expected NotFound when the winner deleted the object, got %v", err)
	}
}

func TestGenericStorage_Update_ReRunsAdmissionOnEachAttempt(t *testing.T) {
	t.Parallel()
	gs, _ := newRacingStorage(1)
	ctx := contextWithNamespace(testNS())

	var seen []string
	validate := func(ctx context.Context, obj, old runtime.Object) error {
		seen = append(seen, old.(*arkv1alpha1.Agent).ResourceVersion)
		return nil
	}

	if _, _, err := gs.Update(ctx, testAgentName, annotationPatch(), nil, validate, false, &metav1.UpdateOptions{}); err != nil {
		t.Fatalf("Update() error = %v", err)
	}
	if len(seen) != 2 || seen[0] != "100" || seen[1] != "101" {
		t.Errorf("admission saw existing resourceVersions %v, want [100 101]", seen)
	}
}

func TestGenericStorage_Update_AdmissionRejectionOnRetryStopsTheWrite(t *testing.T) {
	t.Parallel()
	gs, backend := newRacingStorage(1)
	ctx := contextWithNamespace(testNS())

	validate := func(ctx context.Context, obj, old runtime.Object) error {
		if old.(*arkv1alpha1.Agent).Labels["racer"] != "" {
			return apierrors.NewForbidden(schema.GroupResource{Group: arkv1alpha1.GroupVersion.Group, Resource: "agents"}, testAgentName, errors.New("denied"))
		}
		return nil
	}

	_, _, err := gs.Update(ctx, testAgentName, annotationPatch(), nil, validate, false, &metav1.UpdateOptions{})
	if !apierrors.IsForbidden(err) {
		t.Fatalf("expected Forbidden from the retried admission, got %v", err)
	}
	if backend.updates != 1 {
		t.Errorf("backend updates = %d, want 1", backend.updates)
	}
}

func TestGenericStorage_Update_DoesNotRetryOtherErrors(t *testing.T) {
	t.Parallel()
	gs, backend := newRacingStorage(0)
	backend.updateErr = errors.New("connection reset")
	ctx := contextWithNamespace(testNS())

	_, _, err := gs.Update(ctx, testAgentName, annotationPatch(), nil, nil, false, &metav1.UpdateOptions{})
	if err == nil || apierrors.IsConflict(err) {
		t.Fatalf("expected the backend error, got %v", err)
	}
	if backend.updates != 1 {
		t.Errorf("backend updates = %d, want 1", backend.updates)
	}
}

func TestStatusStorage_Update_RetriesPatchOnConflict(t *testing.T) {
	t.Parallel()
	ss, backend := newRacingStatusStorage(1)
	ctx := contextWithNamespace(testNS())

	if _, _, err := ss.Update(ctx, testAgentName, statusPatch(), nil, nil, false, &metav1.UpdateOptions{}); err != nil {
		t.Fatalf("Update() should have retried past the conflict, got %v", err)
	}

	if backend.updates != 2 {
		t.Errorf("backend updates = %d, want 2", backend.updates)
	}
	stored := backend.objects[retryAgentKey].(*arkv1alpha1.Agent)
	if len(stored.Status.Conditions) != 1 {
		t.Errorf("status patch missing from stored object: %v", stored.Status.Conditions)
	}
	if stored.Labels["racer"] != "1" {
		t.Errorf("winner's write was lost: %v", stored.Labels)
	}
}

func TestStatusStorage_Update_RetriesUntilTheDeadline(t *testing.T) {
	t.Parallel()
	ss, backend := newRacingStatusStorageWithConfig(1<<30, shortTimeoutConfig())
	ctx := contextWithNamespace(testNS())

	_, _, err := ss.Update(ctx, testAgentName, statusPatch(), nil, nil, false, &metav1.UpdateOptions{})
	if !apierrors.IsConflict(err) {
		t.Fatalf("expected Conflict once the deadline passes, got %v", err)
	}
	if backend.updates < 3 {
		t.Errorf("backend updates = %d, want several attempts before the deadline", backend.updates)
	}
}

func TestStatusStorage_Update_PinnedResourceVersionIsNotRetried(t *testing.T) {
	t.Parallel()
	ss, backend := newRacingStatusStorage(1)
	ctx := contextWithNamespace(testNS())

	pinned := backend.objects[retryAgentKey].(*arkv1alpha1.Agent).DeepCopy()
	pinned.Status.Conditions = []metav1.Condition{{Type: "Ready", Status: metav1.ConditionTrue}}

	_, _, err := ss.Update(ctx, testAgentName, &simpleUpdatedObjectInfo{obj: pinned}, nil, nil, false, &metav1.UpdateOptions{})
	if !apierrors.IsConflict(err) {
		t.Fatalf("expected Conflict for a caller that pinned the resourceVersion, got %v", err)
	}
	if backend.updates != 1 {
		t.Errorf("backend updates = %d, want 1", backend.updates)
	}
}

func TestStatusStorage_Update_ReportsNotFoundWhenDeletedDuringRetry(t *testing.T) {
	t.Parallel()
	ss, backend := newRacingStatusStorage(1)
	backend.deleteOnRace = true
	ctx := contextWithNamespace(testNS())

	_, _, err := ss.Update(ctx, testAgentName, statusPatch(), nil, nil, false, &metav1.UpdateOptions{})
	if !apierrors.IsNotFound(err) {
		t.Fatalf("expected NotFound when the winner deleted the object, got %v", err)
	}
}

func TestGenericStorage_Update_StalePinnedResourceVersionFailsWithoutWriting(t *testing.T) {
	t.Parallel()
	gs, backend := newRacingStorage(0)
	ctx := contextWithNamespace(testNS())

	pinned := backend.objects[retryAgentKey].(*arkv1alpha1.Agent).DeepCopy()
	pinned.ResourceVersion = "1"

	_, _, err := gs.Update(ctx, testAgentName, &simpleUpdatedObjectInfo{obj: pinned}, nil, nil, false, &metav1.UpdateOptions{})
	if !apierrors.IsConflict(err) {
		t.Fatalf("expected Conflict, got %v", err)
	}
	if backend.updates != 0 {
		t.Errorf("backend updates = %d, want 0", backend.updates)
	}
}

type deadlineBackend struct {
	*racingBackend
	timeout time.Duration
}

func (b *deadlineBackend) UpdateStatus(ctx context.Context, kind, namespace, name string, obj runtime.Object) error {
	if err := b.racingBackend.UpdateStatus(ctx, kind, namespace, name, obj); err != nil {
		return err
	}
	time.Sleep(b.timeout)
	return nil
}

func (b *deadlineBackend) Get(ctx context.Context, kind, namespace, name string) (runtime.Object, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return b.racingBackend.Get(ctx, kind, namespace, name)
}

func TestStatusStorage_Update_ReadsBackOnAFreshContext(t *testing.T) {
	t.Parallel()
	cfg := shortTimeoutConfig()
	inner := &racingBackend{mockBackend: newMockBackend()}
	seedRacingAgent(inner)
	ss := NewStatusStorage(&deadlineBackend{racingBackend: inner, timeout: 2 * shortStorageTimeout}, &mockConverter{}, cfg)
	ctx := contextWithNamespace(testNS())

	result, _, err := ss.Update(ctx, testAgentName, statusPatch(), nil, nil, false, &metav1.UpdateOptions{})
	if err != nil {
		t.Fatalf("a committed status write must not fail on the read-back, got %v", err)
	}
	if len(result.(*arkv1alpha1.Agent).Status.Conditions) != 1 {
		t.Errorf("read-back missing the committed status: %v", result)
	}
}

func TestStatusStorage_Update_ReRunsAdmissionOnEachAttempt(t *testing.T) {
	t.Parallel()
	ss, _ := newRacingStatusStorageWithConfig(1, agentConfig())
	ctx := contextWithNamespace(testNS())

	var seen []string
	ss.WithAdmission(func(ctx context.Context, obj, old runtime.Object) error {
		seen = append(seen, old.(*arkv1alpha1.Agent).ResourceVersion)
		return nil
	})

	if _, _, err := ss.Update(ctx, testAgentName, statusPatch(), nil, nil, false, &metav1.UpdateOptions{}); err != nil {
		t.Fatalf("Update() error = %v", err)
	}
	if len(seen) != 2 || seen[0] != "100" || seen[1] != "101" {
		t.Errorf("status admission saw stored resourceVersions %v, want [100 101]", seen)
	}
}

func TestStatusStorage_Update_AdmissionRejectionOnRetryStopsTheWrite(t *testing.T) {
	t.Parallel()
	ss, backend := newRacingStatusStorageWithConfig(1, agentConfig())
	ctx := contextWithNamespace(testNS())

	ss.WithAdmission(func(ctx context.Context, obj, old runtime.Object) error {
		if old.(*arkv1alpha1.Agent).Labels["racer"] != "" {
			return apierrors.NewInvalid(arkv1alpha1.GroupVersion.WithKind("Agent").GroupKind(), testAgentName, nil)
		}
		return nil
	})

	_, _, err := ss.Update(ctx, testAgentName, statusPatch(), nil, nil, false, &metav1.UpdateOptions{})
	if !apierrors.IsInvalid(err) {
		t.Fatalf("expected Invalid from the retried status admission, got %v", err)
	}
	if backend.updates != 1 {
		t.Errorf("backend updates = %d, want 1", backend.updates)
	}
}
