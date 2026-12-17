//go:build integration
// +build integration

/* Copyright 2025. McKinsey & Company */

package postgresql

import (
	"context"
	"fmt"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/watch"

	"mckinsey.com/ark/internal/storage"
)

func createBookmarkRVObject(ctx context.Context, b *PostgreSQLBackend, kind, ns, name string) error {
	obj := &integrationTestObject{APIVersion: "ark.mckinsey.com/v1alpha1", Kind: kind}
	obj.Metadata.Name = name
	obj.Metadata.Namespace = ns
	obj.Metadata.UID = "uid-" + kind + "-" + ns + "-" + name
	obj.Spec = map[string]interface{}{"k": name}
	return b.Create(ctx, kind, ns, name, obj)
}

func liveHead(t *testing.T, b *PostgreSQLBackend) int64 {
	t.Helper()
	rv, err := b.getMaxResourceVersion()
	if err != nil {
		t.Fatalf("read store head: %v", err)
	}
	return b.liftHead(rv)
}

func initialEventsEndBookmarkRV(t *testing.T, ev watch.Event) (int64, bool) {
	t.Helper()
	if ev.Type != watch.Bookmark {
		return 0, false
	}
	if v, found := bookmarkAnnotation(t, ev); !found || v != "true" {
		return 0, false
	}
	acc, err := meta.Accessor(ev.Object)
	if err != nil {
		t.Fatalf("bookmark object has no metadata: %v", err)
	}
	rv, err := strconv.ParseInt(acc.GetResourceVersion(), 10, 64)
	if err != nil {
		t.Fatalf("bookmark resourceVersion %q: %v", acc.GetResourceVersion(), err)
	}
	return rv, true
}

func initialEventsEndRV(t *testing.T, w watch.Interface) int64 {
	t.Helper()
	deadline := time.After(15 * time.Second)
	for {
		select {
		case ev, ok := <-w.ResultChan():
			if !ok {
				t.Fatal("watch closed before the initial-events-end bookmark")
			}
			if ev.Type == watch.Error {
				t.Fatalf("watch-list failed: %+v", ev.Object)
			}
			if rv, done := initialEventsEndBookmarkRV(t, ev); done {
				return rv
			}
		case <-deadline:
			t.Fatal("no initial-events-end bookmark within 15s")
		}
	}
}

func watchListBookmarkRV(t *testing.T, ctx context.Context, b *PostgreSQLBackend, kind, ns, rv string) int64 {
	t.Helper()
	w, err := b.Watch(ctx, kind, ns, storage.WatchOptions{
		ResourceVersion:     rv,
		SendInitialEvents:   true,
		AllowWatchBookmarks: true,
	})
	if err != nil {
		t.Fatalf("Watch(rv=%q) failed: %v", rv, err)
	}
	defer w.Stop()
	return initialEventsEndRV(t, w)
}

func seedBookmarkRVObjects(t *testing.T, ctx context.Context, b *PostgreSQLBackend, objects [][3]string) {
	t.Helper()
	for _, o := range objects {
		if err := createBookmarkRVObject(ctx, b, o[0], o[1], o[2]); err != nil {
			t.Fatalf("Create %v failed: %v", o, err)
		}
	}
}

func startBookmarkRVWriter(ctx context.Context, b *PostgreSQLBackend, kind, ns string) (stop func() int64) {
	writerCtx, cancel := context.WithCancel(ctx)
	var wg sync.WaitGroup
	var written atomic.Int64
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; writerCtx.Err() == nil; i++ {
			if createBookmarkRVObject(writerCtx, b, kind, ns, fmt.Sprintf("write-%d", i)) == nil {
				written.Add(1)
			}
			time.Sleep(5 * time.Millisecond)
		}
	}()
	var once sync.Once
	return func() int64 {
		once.Do(func() {
			cancel()
			wg.Wait()
		})
		return written.Load()
	}
}

func assertBookmarkAtLiveHead(t *testing.T, ctx context.Context, b *PostgreSQLBackend, kind, ns string) {
	t.Helper()
	requested := liveHead(t, b)
	if got := watchListBookmarkRV(t, ctx, b, kind, ns, strconv.FormatInt(requested, 10)); got < requested {
		t.Errorf("initial-events-end resourceVersion %d is below the requested %d", got, requested)
	}
}

func assertBookmarkWithoutResourceVersion(t *testing.T, ctx context.Context, b *PostgreSQLBackend, kind, ns string) {
	t.Helper()
	for _, rv := range []string{"", "0"} {
		before := liveHead(t, b)
		if got := watchListBookmarkRV(t, ctx, b, kind, ns, rv); got < before {
			t.Errorf("rv=%q: initial-events-end resourceVersion %d is below the head %d read before the request", rv, got, before)
		}
	}
}

func assertRequestedRVWired(t *testing.T, ctx context.Context, b *PostgreSQLBackend, kind, ns string) {
	t.Helper()
	requested := liveHead(t, b)
	w, err := b.Watch(ctx, kind, ns, storage.WatchOptions{
		ResourceVersion:     strconv.FormatInt(requested, 10),
		SendInitialEvents:   true,
		AllowWatchBookmarks: true,
	})
	if err != nil {
		t.Fatalf("Watch failed: %v", err)
	}
	defer w.Stop()
	if got := w.(*postgresWatcher).requestedRV; got != uint64(requested) {
		t.Errorf("watcher requestedRV = %d, want %d", got, requested)
	}
}

func TestWatchList_InitialEventsEndNeverBelowTheRequest_Integration(t *testing.T) {
	cfg := testConfig(t)
	backend, err := New(cfg, &bookmarkIntegrationConverter{})
	if err != nil {
		t.Fatalf("Failed to create backend: %v", err)
	}
	defer backend.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()

	const (
		watchedKind = "BookmarkRVModel"
		clusterKind = "BookmarkRVConfig"
		fillerKind  = "BookmarkRVFiller"
		testNS      = "bookmark-rv"
	)
	cleanup := func() {
		for _, kind := range []string{watchedKind, clusterKind, fillerKind} {
			_, _ = backend.db.ExecContext(context.Background(), "DELETE FROM resources WHERE kind = $1", kind)
		}
	}
	cleanup()
	t.Cleanup(cleanup)

	objects := [][3]string{
		{watchedKind, testNS, "model-a"},
		{watchedKind, "bookmark-rv-other", "model-b"},
		{clusterKind, "", "config-a"},
	}
	for i := 0; i < 50; i++ {
		objects = append(objects, [3]string{fillerKind, testNS, fmt.Sprintf("seed-%d", i)})
	}
	seedBookmarkRVObjects(t, ctx, backend, objects)

	stopWriter := startBookmarkRVWriter(ctx, backend, fillerKind, testNS)
	defer stopWriter()

	if cached, head := backend.cachedRV.Load(), liveHead(t, backend); cached >= head {
		t.Fatalf("cached head %d is not behind the live head %d; the test would not exercise the stale cache", cached, head)
	}

	cases := []struct {
		name string
		kind string
		ns   string
	}{
		{"namespaced", watchedKind, testNS},
		{"all namespaces", watchedKind, ""},
		{"cluster-scoped", clusterKind, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name+" at the live head", func(t *testing.T) {
			assertBookmarkAtLiveHead(t, ctx, backend, tc.kind, tc.ns)
		})
		t.Run(tc.name+" without a resourceVersion", func(t *testing.T) {
			assertBookmarkWithoutResourceVersion(t, ctx, backend, tc.kind, tc.ns)
		})
	}

	t.Run("requested resourceVersion is wired into the watcher", func(t *testing.T) {
		assertRequestedRVWired(t, ctx, backend, watchedKind, testNS)
	})

	t.Run("namespaced at an older resourceVersion", func(t *testing.T) {
		requested := liveHead(t, backend) - 20
		if got := watchListBookmarkRV(t, ctx, backend, watchedKind, testNS, strconv.FormatInt(requested, 10)); got < requested {
			t.Errorf("initial-events-end resourceVersion %d is below the requested %d", got, requested)
		}
	})

	if written := stopWriter(); written == 0 {
		t.Fatal("the background writer committed nothing; the subtests ran without concurrent writes")
	}

	t.Run("namespaced exactly at a quiet head", func(t *testing.T) {
		requested := liveHead(t, backend)
		if got := watchListBookmarkRV(t, ctx, backend, watchedKind, testNS, strconv.FormatInt(requested, 10)); got != requested {
			t.Errorf("initial-events-end resourceVersion %d, want exactly the quiet head %d", got, requested)
		}
	})
}
