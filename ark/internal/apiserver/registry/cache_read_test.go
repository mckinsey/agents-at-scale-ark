/* Copyright 2025. McKinsey & Company */

package registry

import (
	"context"
	"errors"
	"reflect"
	"testing"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metainternalversion "k8s.io/apimachinery/pkg/apis/meta/internalversion"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/watch"
	k8sstorage "k8s.io/apiserver/pkg/storage"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
)

type fakeReadCache struct {
	getObj    runtime.Object
	getErr    error
	listItems []runtime.Object
	listRV    string
	watcher   watch.Interface
	listErr   error
	watchErr  error
	readyErr  error

	calls     []string
	getKey    string
	getOpts   k8sstorage.GetOptions
	listKey   string
	listOpts  k8sstorage.ListOptions
	watchKey  string
	watchOpts k8sstorage.ListOptions
}

func (f *fakeReadCache) Ready() error { return f.readyErr }

func (f *fakeReadCache) Get(_ context.Context, key string, opts k8sstorage.GetOptions, out runtime.Object) error {
	f.calls = append(f.calls, "get")
	f.getKey, f.getOpts = key, opts
	if f.getErr != nil {
		return f.getErr
	}
	reflect.ValueOf(out).Elem().Set(reflect.ValueOf(f.getObj).Elem())
	return nil
}

func (f *fakeReadCache) GetList(_ context.Context, key string, opts k8sstorage.ListOptions, out runtime.Object) error {
	f.calls = append(f.calls, "list")
	f.listKey, f.listOpts = key, opts
	if f.listErr != nil {
		return f.listErr
	}
	if err := meta.SetList(out, f.listItems); err != nil {
		return err
	}
	out.(metav1.ListInterface).SetResourceVersion(f.listRV)
	return nil
}

func (f *fakeReadCache) Watch(_ context.Context, key string, opts k8sstorage.ListOptions) (watch.Interface, error) {
	f.calls = append(f.calls, "watch")
	f.watchKey, f.watchOpts = key, opts
	if f.watchErr != nil {
		return nil, f.watchErr
	}
	return f.watcher, nil
}

func cachedTestStorage(c *fakeReadCache) (*GenericStorage, *mockBackend) {
	gs, backend := newTestStorage()
	return gs.WithCache(c), backend
}

func TestGenericStorage_GetUsesCacheWhenSet(t *testing.T) {
	t.Parallel()
	cached := &arkv1alpha1.Agent{}
	cached.Name = testAgentName
	cache := &fakeReadCache{getObj: cached}
	gs, _ := cachedTestStorage(cache)

	got, err := gs.Get(contextWithNamespace(testNS()), testAgentName, &metav1.GetOptions{ResourceVersion: "7"})
	if err != nil {
		t.Fatalf("Get() error = %v", err)
	}
	if got.(*arkv1alpha1.Agent).Name != testAgentName {
		t.Fatalf("expected the cached object, got %+v", got)
	}
	if cache.getKey != "/agents/default/test-agent" {
		t.Errorf("unexpected cache key %q", cache.getKey)
	}
	if cache.getOpts.ResourceVersion != "7" {
		t.Errorf("expected resourceVersion 7 to reach the cache, got %q", cache.getOpts.ResourceVersion)
	}
}

func TestGenericStorage_GetCacheNotFoundIsNotFound(t *testing.T) {
	t.Parallel()
	cache := &fakeReadCache{getErr: k8sstorage.NewKeyNotFoundError("/agents/default/missing", 0)}
	gs, _ := cachedTestStorage(cache)

	_, err := gs.Get(contextWithNamespace(testNS()), "missing", &metav1.GetOptions{})
	if !apierrors.IsNotFound(err) {
		t.Fatalf("expected NotFound, got %v", err)
	}
}

func TestGenericStorage_ListUsesCacheWhenSet(t *testing.T) {
	t.Parallel()
	item := arkv1alpha1.Agent{}
	item.Name = "from-cache"
	cache := &fakeReadCache{listItems: []runtime.Object{&item}, listRV: "42"}
	gs, backend := cachedTestStorage(cache)
	backend.err = context.DeadlineExceeded

	selector, _ := labels.Parse("app=test")
	result, err := gs.List(contextWithNamespace(testNS()), &metainternalversion.ListOptions{
		LabelSelector:        selector,
		ResourceVersion:      "40",
		ResourceVersionMatch: metav1.ResourceVersionMatchNotOlderThan,
	})
	if err != nil {
		t.Fatalf("List() error = %v", err)
	}
	list := result.(*arkv1alpha1.AgentList)
	if len(list.Items) != 1 || list.Items[0].Name != "from-cache" {
		t.Fatalf("expected the cached item, got %+v", list.Items)
	}
	if list.ResourceVersion != "42" {
		t.Errorf("expected list resourceVersion 42, got %q", list.ResourceVersion)
	}
	if cache.listKey != "/agents/default" {
		t.Errorf("unexpected cache key %q", cache.listKey)
	}
	opts := cache.listOpts
	if opts.ResourceVersion != "40" || opts.ResourceVersionMatch != metav1.ResourceVersionMatchNotOlderThan || !opts.Recursive {
		t.Errorf("unexpected list options: %+v", opts)
	}
	if opts.Predicate.Label.String() != "app=test" {
		t.Errorf("unexpected predicate: %+v", opts.Predicate)
	}
}

func TestGenericStorage_PaginatedListBypassesCache(t *testing.T) {
	t.Parallel()
	cases := map[string]*metainternalversion.ListOptions{
		"limit":    {Limit: 10},
		"continue": {Continue: "token"},
	}
	for name, options := range cases {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			cache := &fakeReadCache{}
			gs, backend := cachedTestStorage(cache)
			agent := &arkv1alpha1.Agent{}
			agent.Name = testAgentName
			agent.Namespace = testNS()
			backend.objects["Agent/default/test-agent"] = agent

			if _, err := gs.List(contextWithNamespace(testNS()), options); err != nil {
				t.Fatalf("List() error = %v", err)
			}
			if len(cache.calls) != 0 {
				t.Fatalf("paginated lists carry backend continue tokens and must not use the cache, calls: %v", cache.calls)
			}
		})
	}
}

func TestGenericStorage_ListAcrossNamespacesUsesKindKey(t *testing.T) {
	t.Parallel()
	cache := &fakeReadCache{listRV: "1"}
	gs, _ := cachedTestStorage(cache)

	if _, err := gs.List(contextWithNamespace(""), &metainternalversion.ListOptions{}); err != nil {
		t.Fatalf("List() error = %v", err)
	}
	if cache.listKey != "/agents" {
		t.Errorf("expected /agents, got %q", cache.listKey)
	}
}

func TestGenericStorage_UnsupportedFieldSelectorBypassesCache(t *testing.T) {
	t.Parallel()
	cache := &fakeReadCache{}
	gs, _ := cachedTestStorage(cache)

	fs, _ := fields.ParseSelector("status.phase=Running")
	if _, err := gs.List(contextWithNamespace(testNS()), &metainternalversion.ListOptions{FieldSelector: fs}); !apierrors.IsBadRequest(err) {
		t.Fatalf("expected BadRequest from the backend path, got %v", err)
	}
	if _, err := gs.Watch(contextWithNamespace(testNS()), &metainternalversion.ListOptions{FieldSelector: fs}); !apierrors.IsBadRequest(err) {
		t.Fatalf("expected BadRequest from the backend path, got %v", err)
	}
	if len(cache.calls) != 0 {
		t.Fatalf("cache must not be used for unsupported field selectors, calls: %v", cache.calls)
	}
}

func TestGenericStorage_WatchUsesCacheWhenSet(t *testing.T) {
	t.Parallel()
	w := watch.NewFake()
	cache := &fakeReadCache{watcher: w}
	gs, _ := cachedTestStorage(cache)

	got, err := gs.Watch(contextWithNamespace(testNS()), &metainternalversion.ListOptions{
		ResourceVersion:     "9",
		AllowWatchBookmarks: true,
	})
	if err != nil {
		t.Fatalf("Watch() error = %v", err)
	}
	if got != watch.Interface(w) {
		t.Fatal("expected the cache's watcher")
	}
	if cache.watchKey != "/agents/default" {
		t.Errorf("unexpected cache key %q", cache.watchKey)
	}
	opts := cache.watchOpts
	if !opts.Predicate.AllowWatchBookmarks {
		t.Error("the client's bookmark opt-in must reach the cache")
	}
	if opts.ResourceVersion != "9" || !opts.ProgressNotify || !opts.Recursive {
		t.Errorf("unexpected watch options: %+v", opts)
	}
}

func TestGenericStorage_WatchListBypassesTheCache(t *testing.T) {
	t.Parallel()
	cache := &fakeReadCache{watcher: watch.NewFake()}
	gs, _ := cachedTestStorage(cache)

	yes := true
	got, err := gs.Watch(contextWithNamespace(testNS()), &metainternalversion.ListOptions{
		AllowWatchBookmarks: true,
		SendInitialEvents:   &yes,
	})
	if err != nil {
		t.Fatalf("Watch() error = %v", err)
	}
	if got == nil {
		t.Fatal("expected a backend watcher")
	}
	if len(cache.calls) != 0 {
		t.Fatalf("a WatchList request must not reach the cache, got calls %v", cache.calls)
	}
}

func TestGenericStorage_NotReadyCacheFallsBackToTheBackend(t *testing.T) {
	t.Parallel()
	cache := &fakeReadCache{watcher: watch.NewFake(), readyErr: errors.New("watch cache is not ready")}
	gs, _ := cachedTestStorage(cache)
	ctx := contextWithNamespace(testNS())

	if _, err := gs.Watch(ctx, &metainternalversion.ListOptions{}); err != nil {
		t.Fatalf("Watch() error = %v", err)
	}
	if _, err := gs.List(ctx, &metainternalversion.ListOptions{}); err != nil {
		t.Fatalf("List() error = %v", err)
	}
	if _, err := gs.Get(ctx, "a", &metav1.GetOptions{}); err != nil && !apierrors.IsNotFound(err) {
		t.Fatalf("Get() error = %v", err)
	}
	if len(cache.calls) != 0 {
		t.Fatalf("a not-ready cache must be bypassed, got calls %v", cache.calls)
	}
}

func TestGenericStorage_WritesNeverTouchTheCache(t *testing.T) {
	t.Parallel()
	cache := &fakeReadCache{}
	gs, backend := cachedTestStorage(cache)
	ctx := contextWithNamespace(testNS())

	agent := &arkv1alpha1.Agent{}
	agent.Name = testAgentName
	agent.Namespace = testNS()
	backend.objects["Agent/default/test-agent"] = agent

	if _, _, err := gs.Update(ctx, testAgentName, &simpleUpdatedObjectInfo{obj: agent}, nil, nil, false, &metav1.UpdateOptions{}); err != nil {
		t.Fatalf("Update() error = %v", err)
	}
	if _, _, err := gs.Delete(ctx, testAgentName, nil, &metav1.DeleteOptions{}); err != nil {
		t.Fatalf("Delete() error = %v", err)
	}
	if len(cache.calls) != 0 {
		t.Fatalf("writes must read from the backend, cache calls: %v", cache.calls)
	}
}

func TestGenericStorage_NoCacheKeepsBackendPath(t *testing.T) {
	t.Parallel()
	gs, backend := newTestStorage()
	agent := &arkv1alpha1.Agent{}
	agent.Name = testAgentName
	agent.Namespace = testNS()
	backend.objects["Agent/default/test-agent"] = agent

	got, err := gs.Get(contextWithNamespace(testNS()), testAgentName, &metav1.GetOptions{})
	if err != nil || got.(*arkv1alpha1.Agent).Name != testAgentName {
		t.Fatalf("expected the backend object, got %v, %v", got, err)
	}
}

func TestGenericStorage_CacheErrorsAreMapped(t *testing.T) {
	t.Parallel()
	status := apierrors.NewTooManyRequests("not ready", 1)
	cache := &fakeReadCache{getErr: errors.New("boom"), listErr: status, watchErr: errors.New("boom")}
	gs, _ := cachedTestStorage(cache)
	ctx := contextWithNamespace(testNS())

	if _, err := gs.Get(ctx, testAgentName, &metav1.GetOptions{}); !apierrors.IsInternalError(err) {
		t.Fatalf("Get: expected InternalError, got %v", err)
	}
	if _, err := gs.List(ctx, &metainternalversion.ListOptions{}); !apierrors.IsTooManyRequests(err) {
		t.Fatalf("List: expected the API status to pass through, got %v", err)
	}
	if _, err := gs.Watch(ctx, &metainternalversion.ListOptions{}); !apierrors.IsInternalError(err) {
		t.Fatalf("Watch: expected InternalError, got %v", err)
	}
}

func TestGenericStorage_NilOptionsUseTheCache(t *testing.T) {
	t.Parallel()
	w := watch.NewFake()
	cache := &fakeReadCache{getObj: &arkv1alpha1.Agent{}, listRV: "1", watcher: w}
	gs, _ := cachedTestStorage(cache)
	ctx := contextWithNamespace(testNS())

	if _, err := gs.Get(ctx, testAgentName, nil); err != nil {
		t.Fatalf("Get: %v", err)
	}
	if _, err := gs.List(ctx, nil); err != nil {
		t.Fatalf("List: %v", err)
	}
	if _, err := gs.Watch(ctx, nil); err != nil {
		t.Fatalf("Watch: %v", err)
	}
	if len(cache.calls) != 3 {
		t.Fatalf("expected 3 cache calls, got %v", cache.calls)
	}
}

func TestGenericStorage_FieldSelectorOnNameUsesCache(t *testing.T) {
	t.Parallel()
	cache := &fakeReadCache{listRV: "1"}
	gs, _ := cachedTestStorage(cache)

	fs, _ := fields.ParseSelector("metadata.name=" + testAgentName)
	if _, err := gs.List(contextWithNamespace(testNS()), &metainternalversion.ListOptions{FieldSelector: fs}); err != nil {
		t.Fatalf("List: %v", err)
	}
	if cache.listOpts.Predicate.Field.String() != "metadata.name="+testAgentName {
		t.Fatalf("expected the field selector to reach the cache, got %q", cache.listOpts.Predicate.Field.String())
	}
}

func TestGenericStorage_CacheKeyClusterScoped(t *testing.T) {
	t.Parallel()
	gs, _ := newTestStorage()
	if got := gs.cacheKey("", ""); got != "/"+gs.config.Resource {
		t.Fatalf("unexpected key %q", got)
	}
}
