/* Copyright 2025. McKinsey & Company */

package cacheradapter

import (
	"context"
	"fmt"
	"strconv"
	"sync"
	"testing"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/serializer"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/apiserver/pkg/storage"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
	arkstorage "mckinsey.com/ark/internal/storage"
)

const agentKind = "Agent"

type fakeBackend struct {
	mu       sync.Mutex
	rv       int64
	objs     map[string]*arkv1alpha1.Agent
	history  []fakeEvent
	watchers []*fakeWatcher
	watchErr error
	gate     chan struct{}
}

type fakeEvent struct {
	rv  int64
	evt watch.Event
}

type fakeWatcher struct {
	ch   chan watch.Event
	once sync.Once
}

func (w *fakeWatcher) Stop()                          { w.once.Do(func() { close(w.ch) }) }
func (w *fakeWatcher) ResultChan() <-chan watch.Event { return w.ch }

func newFakeBackend() *fakeBackend {
	return &fakeBackend{objs: map[string]*arkv1alpha1.Agent{}}
}

func (f *fakeBackend) publish(t watch.EventType, obj *arkv1alpha1.Agent) {
	ev := watch.Event{Type: t, Object: obj.DeepCopy()}
	f.history = append(f.history, fakeEvent{rv: f.rv, evt: ev})
	for _, w := range f.watchers {
		w.ch <- ev
	}
}

func (f *fakeBackend) Create(_ context.Context, _, namespace, name string, obj runtime.Object) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.rv++
	agent := obj.(*arkv1alpha1.Agent).DeepCopy()
	agent.Namespace = namespace
	agent.Name = name
	agent.ResourceVersion = strconv.FormatInt(f.rv, 10)
	f.objs[namespace+"/"+name] = agent
	f.publish(watch.Added, agent)
	return nil
}

func (f *fakeBackend) Get(_ context.Context, _, namespace, name string) (runtime.Object, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	obj, ok := f.objs[namespace+"/"+name]
	if !ok {
		return nil, arkstorage.ErrNotFound
	}
	return obj.DeepCopy(), nil
}

func (f *fakeBackend) List(_ context.Context, _, namespace string, _ arkstorage.ListOptions) ([]runtime.Object, string, int64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []runtime.Object
	for _, o := range f.objs {
		if namespace == "" || o.Namespace == namespace {
			out = append(out, o.DeepCopy())
		}
	}
	return out, "", f.rv, nil
}

func (f *fakeBackend) Update(context.Context, string, string, string, runtime.Object) error {
	return fmt.Errorf("not used")
}

func (f *fakeBackend) UpdateStatus(context.Context, string, string, string, runtime.Object) error {
	return fmt.Errorf("not used")
}

func (f *fakeBackend) Delete(context.Context, string, string, string) error {
	return fmt.Errorf("not used")
}

func (f *fakeBackend) Watch(_ context.Context, _, namespace string, opts arkstorage.WatchOptions) (watch.Interface, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.watchErr != nil {
		return nil, f.watchErr
	}
	if f.gate != nil {
		gate := f.gate
		f.mu.Unlock()
		<-gate
		f.mu.Lock()
	}
	w := &fakeWatcher{ch: make(chan watch.Event, 1024)}
	from, _ := strconv.ParseInt(opts.ResourceVersion, 10, 64)
	if opts.SendInitialEvents {
		for _, o := range f.objs {
			w.ch <- watch.Event{Type: watch.Added, Object: o.DeepCopy()}
		}
		bookmark := &arkv1alpha1.Agent{ObjectMeta: metav1.ObjectMeta{
			ResourceVersion: strconv.FormatInt(f.rv, 10),
			Annotations:     map[string]string{metav1.InitialEventsAnnotationKey: "true"},
		}}
		w.ch <- watch.Event{Type: watch.Bookmark, Object: bookmark}
		from = f.rv
	}
	for _, h := range f.history {
		if h.rv > from {
			w.ch <- h.evt
		}
	}
	f.watchers = append(f.watchers, w)
	return w, nil
}

func (f *fakeBackend) GetResourceVersion(context.Context, string, string, string) (int64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.rv, nil
}

func (f *fakeBackend) RequireResourceVersion(context.Context, uint64) error { return nil }
func (f *fakeBackend) Close() error                                         { return nil }

func newAgent(name string) *arkv1alpha1.Agent {
	return &arkv1alpha1.Agent{ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: "default"}}
}

func newTestCacher(t *testing.T, backend arkstorage.Backend) *CachedStore {
	t.Helper()
	scheme := runtime.NewScheme()
	if err := arkv1alpha1.AddToScheme(scheme); err != nil {
		t.Fatalf("add to scheme: %v", err)
	}
	c, err := NewCachedStore(newAgentAdapter(backend, true), "agents",
		serializer.NewCodecFactory(scheme).LegacyCodec(arkv1alpha1.GroupVersion), 75*time.Second)
	if err != nil {
		t.Fatalf("new cached store: %v", err)
	}
	t.Cleanup(c.Stop)
	return c
}

func everything() storage.SelectionPredicate {
	return storage.SelectionPredicate{Label: labels.Everything(), Field: fields.Everything(), GetAttrs: GetAttrs}
}

func TestAdapterFeedsCacher_ListAndWatchFromRV(t *testing.T) {
	backend := newFakeBackend()
	for _, n := range []string{"a", "b", "c"} {
		if err := backend.Create(context.Background(), agentKind, "default", n, newAgent(n)); err != nil {
			t.Fatalf("create %s: %v", n, err)
		}
	}
	c := newTestCacher(t, backend)

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	if err := c.Wait(ctx); err != nil {
		t.Fatalf("cache never became ready: %v", err)
	}

	list := &arkv1alpha1.AgentList{}
	if err := c.GetList(ctx, "/agents/default", storage.ListOptions{
		ResourceVersion: "0", Recursive: true, Predicate: everything(),
	}, list); err != nil {
		t.Fatalf("get list: %v", err)
	}
	if len(list.Items) != 3 {
		t.Fatalf("expected 3 items from the cache, got %d", len(list.Items))
	}
	if list.ResourceVersion == "" || list.ResourceVersion == "0" {
		t.Fatalf("expected a non-zero list resourceVersion, got %q", list.ResourceVersion)
	}

	w, err := c.Watch(ctx, "/agents/default", storage.ListOptions{
		ResourceVersion: list.ResourceVersion, Recursive: true, Predicate: everything(),
	})
	if err != nil {
		t.Fatalf("watch: %v", err)
	}
	defer w.Stop()

	if err := backend.Create(ctx, agentKind, "default", "d", newAgent("d")); err != nil {
		t.Fatalf("create d: %v", err)
	}

	select {
	case ev := <-w.ResultChan():
		if ev.Type != watch.Added {
			t.Fatalf("expected ADDED, got %s", ev.Type)
		}
		accessor, _ := meta.Accessor(ev.Object)
		if accessor.GetName() != "d" {
			t.Fatalf("expected event for d, got %s", accessor.GetName())
		}
	case <-ctx.Done():
		t.Fatal("no event within 10s")
	}
}

func newAgentAdapter(backend arkstorage.Backend, namespaced bool) *Adapter {
	return New(backend, agentKind, namespaced,
		func() runtime.Object { return &arkv1alpha1.Agent{} },
		func() runtime.Object { return &arkv1alpha1.AgentList{} })
}

func TestAdapterGetList_NamespaceKey(t *testing.T) {
	backend := newFakeBackend()
	for ns, name := range map[string]string{"one": "a", "two": "b"} {
		agent := newAgent(name)
		agent.Namespace = ns
		if err := backend.Create(context.Background(), agentKind, ns, name, agent); err != nil {
			t.Fatalf("create: %v", err)
		}
	}
	adapter := newAgentAdapter(backend, true)

	list := &arkv1alpha1.AgentList{}
	if err := adapter.GetList(context.Background(), "/agents/two", storage.ListOptions{Predicate: everything()}, list); err != nil {
		t.Fatalf("get list: %v", err)
	}
	if len(list.Items) != 1 || list.Items[0].Name != "b" {
		t.Fatalf("expected only b from namespace two, got %+v", list.Items)
	}

	all := &arkv1alpha1.AgentList{}
	if err := adapter.GetList(context.Background(), "/agents", storage.ListOptions{Predicate: everything()}, all); err != nil {
		t.Fatalf("get list all: %v", err)
	}
	if len(all.Items) != 2 {
		t.Fatalf("expected 2 items across namespaces, got %d", len(all.Items))
	}
}

func TestAdapterGet_NamespacedKeyAndNotFound(t *testing.T) {
	backend := newFakeBackend()
	if err := backend.Create(context.Background(), agentKind, "default", "a", newAgent("a")); err != nil {
		t.Fatalf("create: %v", err)
	}
	adapter := newAgentAdapter(backend, true)

	got := &arkv1alpha1.Agent{}
	if err := adapter.Get(context.Background(), "/agents/default/a", storage.GetOptions{}, got); err != nil {
		t.Fatalf("get: %v", err)
	}
	if got.Name != "a" {
		t.Fatalf("expected a, got %q", got.Name)
	}

	err := adapter.Get(context.Background(), "/agents/default/missing", storage.GetOptions{}, &arkv1alpha1.Agent{})
	if !storage.IsNotFound(err) {
		t.Fatalf("expected a storage not-found error, got %v", err)
	}

	ignored := &arkv1alpha1.Agent{}
	if err := adapter.Get(context.Background(), "/agents/default/missing", storage.GetOptions{IgnoreNotFound: true}, ignored); err != nil {
		t.Fatalf("ignore not found: %v", err)
	}
}

func TestAdapterGetList_ClusterScoped(t *testing.T) {
	backend := newFakeBackend()
	cluster := newAgent("cluster-a")
	cluster.Namespace = ""
	if err := backend.Create(context.Background(), agentKind, "", "cluster-a", cluster); err != nil {
		t.Fatalf("create: %v", err)
	}
	adapter := newAgentAdapter(backend, false)

	list := &arkv1alpha1.AgentList{}
	if err := adapter.GetList(context.Background(), "/agents", storage.ListOptions{Predicate: everything()}, list); err != nil {
		t.Fatalf("get list: %v", err)
	}
	if len(list.Items) != 1 {
		t.Fatalf("expected 1 cluster-scoped item, got %d", len(list.Items))
	}

	got := &arkv1alpha1.Agent{}
	if err := adapter.Get(context.Background(), "/agents/cluster-a", storage.GetOptions{}, got); err != nil {
		t.Fatalf("get: %v", err)
	}
	if got.Name != "cluster-a" {
		t.Fatalf("expected cluster-a, got %q", got.Name)
	}
}

func TestAdapterWatch_ExpiredRVReturnsGone(t *testing.T) {
	backend := newFakeBackend()
	backend.watchErr = arkstorage.ErrResourceExpired
	adapter := newAgentAdapter(backend, true)

	_, err := adapter.Watch(context.Background(), "/agents", storage.ListOptions{ResourceVersion: "1"})
	if !apierrors.IsResourceExpired(err) {
		t.Fatalf("expected a 410 resource-expired error, got %v", err)
	}
}

func TestAdapterWatch_TooLargeRVReturnsRetryableError(t *testing.T) {
	backend := newFakeBackend()
	backend.watchErr = arkstorage.NewTooLargeResourceVersionError(50, 10)
	adapter := newAgentAdapter(backend, true)

	_, err := adapter.Watch(context.Background(), "/agents", storage.ListOptions{ResourceVersion: "50"})
	if !storage.IsTooLargeResourceVersion(err) {
		t.Fatalf("expected a too-large resource version error, got %v", err)
	}
}

func TestGetAttrs_Fields(t *testing.T) {
	agent := newAgent("a")
	agent.Labels = map[string]string{"team": "x"}

	lbls, flds, err := GetAttrs(agent)
	if err != nil {
		t.Fatalf("get attrs: %v", err)
	}
	if lbls["team"] != "x" {
		t.Fatalf("expected label team=x, got %v", lbls)
	}
	if flds["metadata.name"] != "a" || flds["metadata.namespace"] != "default" {
		t.Fatalf("unexpected fields: %v", flds)
	}
}

func TestCachedStore_ReadYourWrite(t *testing.T) {
	backend := newFakeBackend()
	c := newTestCacher(t, backend)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := c.Wait(ctx); err != nil {
		t.Fatalf("not ready: %v", err)
	}

	if err := backend.Create(ctx, agentKind, "default", "fresh", newAgent("fresh")); err != nil {
		t.Fatalf("create: %v", err)
	}
	writeRV, _ := backend.GetResourceVersion(ctx, agentKind, "default", "fresh")

	list := &arkv1alpha1.AgentList{}
	if err := c.GetList(ctx, "/agents/default", storage.ListOptions{
		ResourceVersion:      strconv.FormatInt(writeRV, 10),
		ResourceVersionMatch: metav1.ResourceVersionMatchNotOlderThan,
		Recursive:            true,
		Predicate:            everything(),
	}, list); err != nil {
		t.Fatalf("get list: %v", err)
	}
	if len(list.Items) != 1 || list.Items[0].Name != "fresh" {
		t.Fatalf("expected the just-written object, got %+v", list.Items)
	}

	got := &arkv1alpha1.Agent{}
	if err := c.Get(ctx, "/agents/default/fresh", storage.GetOptions{ResourceVersion: strconv.FormatInt(writeRV, 10)}, got); err != nil {
		t.Fatalf("get: %v", err)
	}
	if got.Name != "fresh" {
		t.Fatalf("expected fresh, got %q", got.Name)
	}
}

func TestCachedStore_NotReadyBeforeInitialList(t *testing.T) {
	backend := newFakeBackend()
	backend.gate = make(chan struct{})
	c := newTestCacher(t, backend)

	if err := c.Ready(); err == nil {
		t.Fatal("expected Ready to fail while the initial list has not completed")
	}
	err := c.GetList(context.Background(), "/agents/default", storage.ListOptions{
		ResourceVersion: "0", Recursive: true, Predicate: everything(),
	}, &arkv1alpha1.AgentList{})
	if !apierrors.IsTooManyRequests(err) {
		t.Fatalf("expected 429 while not ready, got %v", err)
	}

	close(backend.gate)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := c.Wait(ctx); err != nil {
		t.Fatalf("not ready after the gate opened: %v", err)
	}
	if err := c.Ready(); err != nil {
		t.Fatalf("Ready after Wait: %v", err)
	}
}

func TestCachedStore_WatchBelowWindowGone(t *testing.T) {
	backend := newFakeBackend()
	for _, n := range []string{"a", "b", "c"} {
		if err := backend.Create(context.Background(), agentKind, "default", n, newAgent(n)); err != nil {
			t.Fatalf("create %s: %v", n, err)
		}
	}
	c := newTestCacher(t, backend)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := c.Wait(ctx); err != nil {
		t.Fatalf("not ready: %v", err)
	}

	w, err := c.Watch(ctx, "/agents/default", storage.ListOptions{
		ResourceVersion: "1", Recursive: true, Predicate: everything(),
	})
	if err == nil {
		defer w.Stop()
		select {
		case ev := <-w.ResultChan():
			if ev.Type != watch.Error {
				t.Fatalf("expected an ERROR event for an expired version, got %s", ev.Type)
			}
			status, ok := ev.Object.(*metav1.Status)
			if !ok || status.Code != 410 {
				t.Fatalf("expected a 410 status, got %#v", ev.Object)
			}
		case <-ctx.Done():
			t.Fatal("watch below the window neither failed nor sent an error event")
		}
		return
	}
	if !apierrors.IsResourceExpired(err) {
		t.Fatalf("expected a 410 resource-expired error, got %v", err)
	}
}

func TestCachedStore_StopStopsTheBackendWatch(t *testing.T) {
	backend := newFakeBackend()
	scheme := runtime.NewScheme()
	if err := arkv1alpha1.AddToScheme(scheme); err != nil {
		t.Fatalf("add to scheme: %v", err)
	}
	c, err := NewCachedStore(newAgentAdapter(backend, true), "agents",
		serializer.NewCodecFactory(scheme).LegacyCodec(arkv1alpha1.GroupVersion), 75*time.Second)
	if err != nil {
		t.Fatalf("new cached store: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := c.Wait(ctx); err != nil {
		t.Fatalf("not ready: %v", err)
	}

	c.Stop()

	backend.mu.Lock()
	watchers := append([]*fakeWatcher(nil), backend.watchers...)
	backend.mu.Unlock()
	if len(watchers) == 0 {
		t.Fatal("expected the cache to have opened a backend watch")
	}
	deadline := time.After(5 * time.Second)
	for _, w := range watchers {
		select {
		case _, ok := <-w.ResultChan():
			for ok {
				select {
				case _, ok = <-w.ResultChan():
				case <-deadline:
					t.Fatal("backend watch still open after Stop")
				}
			}
		case <-deadline:
			t.Fatal("backend watch still open after Stop")
		}
	}
}

type failingGetBackend struct {
	*fakeBackend
	err error
}

func (f failingGetBackend) Get(context.Context, string, string, string) (runtime.Object, error) {
	return nil, f.err
}

func TestAdapterGet_MapsBackendErrors(t *testing.T) {
	t.Parallel()
	backend := failingGetBackend{fakeBackend: newFakeBackend(), err: fmt.Errorf("bad: %w", arkstorage.ErrInvalidRequest)}
	adapter := newAgentAdapter(backend, true)

	err := adapter.Get(context.Background(), "/agents/default/a", storage.GetOptions{}, &arkv1alpha1.Agent{})
	if !apierrors.IsBadRequest(err) {
		t.Fatalf("expected a typed BadRequest, got %v", err)
	}
}
