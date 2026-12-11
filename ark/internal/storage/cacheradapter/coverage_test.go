/* Copyright 2025. McKinsey & Company */

package cacheradapter

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/apiserver/pkg/storage"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
	arkstorage "mckinsey.com/ark/internal/storage"
)

type failingBackend struct {
	arkstorage.Backend
	getErr  error
	listErr error
	listRV  int64
	gotList arkstorage.ListOptions
}

func (f *failingBackend) Get(ctx context.Context, kind, namespace, name string) (runtime.Object, error) {
	if f.getErr != nil {
		return nil, f.getErr
	}
	return f.Backend.Get(ctx, kind, namespace, name)
}

func (f *failingBackend) List(ctx context.Context, kind, namespace string, opts arkstorage.ListOptions) ([]runtime.Object, string, int64, error) {
	f.gotList = opts
	if f.listErr != nil {
		return nil, "", 0, f.listErr
	}
	objs, token, rv, err := f.Backend.List(ctx, kind, namespace, opts)
	if f.listRV != 0 {
		rv = f.listRV
	}
	return objs, token, rv, err
}

func TestMapError(t *testing.T) {
	t.Parallel()
	if mapError(nil) != nil {
		t.Fatal("nil must map to nil")
	}
	if err := mapError(fmt.Errorf("bad: %w", arkstorage.ErrInvalidRequest)); !apierrors.IsBadRequest(err) {
		t.Fatalf("expected BadRequest, got %v", err)
	}
	if err := mapError(fmt.Errorf("old: %w", arkstorage.ErrResourceExpired)); !apierrors.IsResourceExpired(err) {
		t.Fatalf("expected ResourceExpired, got %v", err)
	}
	plain := errors.New("boom")
	if err := mapError(plain); !errors.Is(err, plain) {
		t.Fatalf("expected the original error, got %v", err)
	}
}

func TestAdapter_WritesAreNotSupported(t *testing.T) {
	t.Parallel()
	a := newAgentAdapter(newFakeBackend(), true)
	ctx := context.Background()
	if err := a.Create(ctx, "/agents/default/x", nil, nil, 0); !errors.Is(err, errWriteNotSupported) {
		t.Fatalf("Create: %v", err)
	}
	if err := a.Delete(ctx, "/agents/default/x", nil, nil, nil, nil, storage.DeleteOptions{}); !errors.Is(err, errWriteNotSupported) {
		t.Fatalf("Delete: %v", err)
	}
	if err := a.GuaranteedUpdate(ctx, "/agents/default/x", nil, false, nil, nil, nil); !errors.Is(err, errWriteNotSupported) {
		t.Fatalf("GuaranteedUpdate: %v", err)
	}
}

func TestAdapter_NoOpMethods(t *testing.T) {
	t.Parallel()
	a := newAgentAdapter(newFakeBackend(), true)
	ctx := context.Background()
	if a.Versioner() == nil {
		t.Error("unexpected versioner")
	}
	if _, err := a.Stats(ctx); err != nil {
		t.Errorf("Stats: %v", err)
	}
	if err := a.ReadinessCheck(); err != nil {
		t.Errorf("ReadinessCheck: %v", err)
	}
	if err := a.RequestWatchProgress(ctx); err != nil {
		t.Errorf("RequestWatchProgress: %v", err)
	}
	if err := a.EnableResourceSizeEstimation(nil); err != nil {
		t.Errorf("EnableResourceSizeEstimation: %v", err)
	}
	if a.CompactRevision() != 0 {
		t.Error("unexpected compact revision")
	}
}

func TestAdapterGet_IgnoreNotFoundAndBackendError(t *testing.T) {
	t.Parallel()
	a := newAgentAdapter(newFakeBackend(), true)
	out := &arkv1alpha1.Agent{}
	out.Name = "stale"
	if err := a.Get(context.Background(), "/agents/default/missing", storage.GetOptions{IgnoreNotFound: true}, out); err != nil {
		t.Fatalf("IgnoreNotFound: %v", err)
	}
	if out.Name != "" {
		t.Fatalf("expected a zeroed object, got %q", out.Name)
	}

	boom := errors.New("boom")
	failing := newAgentAdapter(&failingBackend{Backend: newFakeBackend(), getErr: boom}, true)
	if err := failing.Get(context.Background(), "/agents/default/x", storage.GetOptions{}, &arkv1alpha1.Agent{}); !errors.Is(err, boom) {
		t.Fatalf("expected the backend error, got %v", err)
	}
}

func TestAdapterGetList_PassesSelectorsAndMapsErrors(t *testing.T) {
	t.Parallel()
	backend := &failingBackend{Backend: newFakeBackend(), listRV: 7}
	a := newAgentAdapter(backend, true)

	label, _ := labels.Parse("app=test")
	field, _ := fields.ParseSelector("metadata.name=x")
	pred := storage.SelectionPredicate{Label: label, Field: field, GetAttrs: GetAttrs, Limit: 5, Continue: "tok"}
	if err := a.GetList(context.Background(), "/agents/default", storage.ListOptions{Predicate: pred, ResourceVersion: "3"}, &arkv1alpha1.AgentList{}); err != nil {
		t.Fatalf("GetList: %v", err)
	}
	got := backend.gotList
	if got.LabelSelector != "app=test" || got.FieldSelector != "metadata.name=x" || got.Limit != 5 || got.Continue != "tok" || got.ResourceVersion != "3" {
		t.Fatalf("unexpected list options: %+v", got)
	}

	backend.listErr = fmt.Errorf("bad: %w", arkstorage.ErrInvalidRequest)
	if err := a.GetList(context.Background(), "/agents/default", storage.ListOptions{Predicate: everything()}, &arkv1alpha1.AgentList{}); !apierrors.IsBadRequest(err) {
		t.Fatalf("expected BadRequest, got %v", err)
	}
}

func TestAdapterGetCurrentResourceVersion(t *testing.T) {
	t.Parallel()
	backend := &failingBackend{Backend: newFakeBackend(), listRV: 42}
	a := newAgentAdapter(backend, true)
	rv, err := a.GetCurrentResourceVersion(context.Background())
	if err != nil || rv != 42 {
		t.Fatalf("expected 42, got %d, %v", rv, err)
	}

	backend.listErr = errors.New("boom")
	if _, err := a.GetCurrentResourceVersion(context.Background()); err == nil {
		t.Fatal("expected the backend error")
	}
}

func TestAdapterWatch_ProgressNotifyAndSendInitialEvents(t *testing.T) {
	t.Parallel()
	backend := newFakeBackend()
	a := newAgentAdapter(backend, true)

	w, err := a.Watch(context.Background(), "/agents/default", storage.ListOptions{ResourceVersion: "0", ProgressNotify: true})
	if err != nil {
		t.Fatalf("Watch: %v", err)
	}
	w.Stop()

	yes := true
	w, err = a.Watch(context.Background(), "/agents/default", storage.ListOptions{SendInitialEvents: &yes})
	if err != nil {
		t.Fatalf("Watch with initial events: %v", err)
	}
	defer w.Stop()
	if ev, ok := nextEvent(t, w); !ok || ev.Type != watch.Bookmark {
		t.Fatalf("expected the initial-events bookmark, got %v ok=%v", ev.Type, ok)
	}
}

func TestOrderGuard_IgnoresNonObjectEvents(t *testing.T) {
	t.Parallel()
	inner := watch.NewFake()
	g := newOrderGuard(inner, "Agent", 0, true)
	defer g.Stop()

	go func() {
		inner.Add(agentAt("a", 10))
		inner.Action(watch.Bookmark, agentAt("", 3))
		inner.Action(watch.Error, &metav1.Status{Status: metav1.StatusFailure})
		inner.Add(&arkv1alpha1.Agent{})
		inner.Add(agentAt("bad", 0))
		inner.Add(&arkv1alpha1.Agent{ObjectMeta: metav1.ObjectMeta{Name: "x", ResourceVersion: "not-a-number"}})
	}()
	for i := 0; i < 6; i++ {
		if ev, ok := nextEvent(t, g); !ok || (ev.Type == watch.Error && i != 2) {
			t.Fatalf("event %d: unexpected %v ok=%v", i, ev.Type, ok)
		}
	}
}

func TestOrderGuard_PrunesSeenRVs(t *testing.T) {
	t.Parallel()
	inner := watch.NewFake()
	g := newOrderGuard(inner, "Agent", 0, true)
	defer g.Stop()

	total := seenRVsPruneAt + 10
	go func() {
		for i := 1; i <= total; i++ {
			inner.Add(agentAt("a", uint64(i)))
		}
	}()
	for i := 0; i < total; i++ {
		if ev, ok := nextEvent(t, g); !ok || ev.Type == watch.Error {
			t.Fatalf("event %d: unexpected %v ok=%v", i, ev.Type, ok)
		}
	}
	if len(g.seen) > seenRVsPruneAt {
		t.Fatalf("expected the seen set to be pruned, got %d entries", len(g.seen))
	}
}

func TestOrderGuard_InnerCloseClosesOutput(t *testing.T) {
	t.Parallel()
	inner := watch.NewFake()
	g := newOrderGuard(inner, "Agent", 0, false)
	inner.Stop()
	if _, ok := nextEvent(t, g); ok {
		t.Fatal("expected the output to close when the inner watch closes")
	}
}

func TestOrderGuard_StopWhileSendIsBlocked(t *testing.T) {
	t.Parallel()
	inner := watch.NewFake()
	g := newOrderGuard(inner, "Agent", 0, false)
	inner.Add(agentAt("a", 1))
	time.Sleep(50 * time.Millisecond)
	g.Stop()
	deadline := time.After(2 * time.Second)
	for {
		select {
		case _, ok := <-g.ResultChan():
			if !ok {
				return
			}
		case <-deadline:
			t.Fatal("output did not close after Stop")
		}
	}
}

func TestCachedStore_WaitReadyAndReads(t *testing.T) {
	t.Parallel()
	backend := newFakeBackend()
	if err := backend.Create(context.Background(), agentKind, "default", "a", newAgent("a")); err != nil {
		t.Fatalf("create: %v", err)
	}
	store := newTestCacher(t, backend)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := store.Wait(ctx); err != nil {
		t.Fatalf("Wait: %v", err)
	}
	if err := store.Ready(); err != nil {
		t.Fatalf("Ready: %v", err)
	}

	got := &arkv1alpha1.Agent{}
	if err := store.Get(ctx, "/agents/default/a", storage.GetOptions{ResourceVersion: "0"}, got); err != nil || got.Name != "a" {
		t.Fatalf("Get: %v %q", err, got.Name)
	}
	list := &arkv1alpha1.AgentList{}
	if err := store.GetList(ctx, "/agents/default", storage.ListOptions{ResourceVersion: "0", Recursive: true, Predicate: everything()}, list); err != nil || len(list.Items) != 1 {
		t.Fatalf("GetList: %v %d", err, len(list.Items))
	}
}

func TestCachedStore_NotReadyReportsError(t *testing.T) {
	t.Parallel()
	backend := newFakeBackend()
	backend.gate = make(chan struct{})
	store := newTestCacher(t, backend)
	defer close(backend.gate)
	if err := store.Ready(); !errors.Is(err, errCacheNotReady) {
		t.Fatalf("expected errCacheNotReady, got %v", err)
	}
}

func TestAdapter_KeyFunc(t *testing.T) {
	t.Parallel()
	agent := newAgent("a")
	if key, err := newAgentAdapter(newFakeBackend(), true).keyFunc("/agents")(agent); err != nil || key != "/agents/default/a" {
		t.Fatalf("namespaced key: %q %v", key, err)
	}
	if key, err := newAgentAdapter(newFakeBackend(), false).keyFunc("/agents")(agent); err != nil || key != "/agents/a" {
		t.Fatalf("cluster key: %q %v", key, err)
	}
	if _, err := newAgentAdapter(newFakeBackend(), true).keyFunc("/agents")(nil); err == nil {
		t.Fatal("expected an error for an object without metadata")
	}
}

func TestGetAttrs_InvalidObject(t *testing.T) {
	t.Parallel()
	if _, _, err := GetAttrs(nil); err == nil {
		t.Fatal("expected an error for a nil object")
	}
}
