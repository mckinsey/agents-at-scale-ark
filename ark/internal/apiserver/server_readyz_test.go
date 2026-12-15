/* Copyright 2025. McKinsey & Company */

package apiserver

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/watch"

	"mckinsey.com/ark/internal/storage"
	"mckinsey.com/ark/internal/storage/postgresql"
)

func TestServerReadyz_NotInitialized(t *testing.T) {
	t.Parallel()

	s := New(Config{})
	if err := s.Readyz(httptest.NewRequest(http.MethodGet, "/readyz", nil)); err == nil {
		t.Fatal("expected error before backend is initialized")
	}
}

type fakeReadyChecker struct{ err error }

func (f fakeReadyChecker) Ready() error { return f.err }

func TestCachesReady(t *testing.T) {
	t.Parallel()

	if err := cachesReady(nil); err != nil {
		t.Fatalf("no caches must be ready, got %v", err)
	}
	if err := cachesReady([]readyChecker{fakeReadyChecker{}, fakeReadyChecker{}}); err != nil {
		t.Fatalf("all ready must pass, got %v", err)
	}
	notReady := errors.New("watch cache is not ready")
	err := cachesReady([]readyChecker{fakeReadyChecker{}, fakeReadyChecker{err: notReady}})
	if !errors.Is(err, notReady) {
		t.Fatalf("expected the not-ready error, got %v", err)
	}
}

func TestCachesReadyWithGrace(t *testing.T) {
	t.Parallel()

	notReady := errors.New("watch cache is not ready")
	stuck := []readyChecker{fakeReadyChecker{}, fakeReadyChecker{err: notReady}}

	if degraded, err := cachesReadyWithGrace(stuck, time.Second); !errors.Is(err, notReady) || degraded {
		t.Fatalf("within the grace a stuck cache must hold readiness, got err=%v degraded=%v", err, degraded)
	}
	if degraded, err := cachesReadyWithGrace(stuck, 2*time.Minute); err != nil || !degraded {
		t.Fatalf("after the grace a stuck cache must degrade instead of blocking, got err=%v degraded=%v", err, degraded)
	}
	if degraded, err := cachesReadyWithGrace([]readyChecker{fakeReadyChecker{}}, 2*time.Minute); err != nil || degraded {
		t.Fatalf("ready caches are not degraded, got err=%v degraded=%v", err, degraded)
	}
}

func TestWatchCacheEventsWindowStaysBelowRelistBackstop(t *testing.T) {
	t.Parallel()

	if watchCacheEventsWindow >= postgresql.RelistBackstop {
		t.Fatalf("watch cache window %s must stay below the relist backstop %s", watchCacheEventsWindow, postgresql.RelistBackstop)
	}
}

func TestCachesReadiness_NotReadyUntilBuilt(t *testing.T) {
	t.Parallel()

	off := New(Config{})
	if err := off.cachesReadiness(); err != nil {
		t.Fatalf("watch cache off must not gate readiness, got %v", err)
	}

	on := New(Config{WatchCache: true})
	if err := on.cachesReadiness(); err == nil {
		t.Fatal("watch cache on must not be ready before the caches are built")
	}
	on.markCachesBuilt()
	if err := on.cachesReadiness(); err != nil {
		t.Fatalf("built with no caches to wait for must be ready, got %v", err)
	}
}

func TestStorageReady(t *testing.T) {
	t.Parallel()

	ready := make(chan struct{})
	close(ready)

	t.Run("backend healthy", func(t *testing.T) {
		if err := storageReady(context.Background(), ready, func(context.Context) error { return nil }); err != nil {
			t.Fatalf("expected nil, got %v", err)
		}
	})

	t.Run("backend unhealthy", func(t *testing.T) {
		pingErr := errors.New("db down")
		err := storageReady(context.Background(), ready, func(context.Context) error { return pingErr })
		if !errors.Is(err, pingErr) {
			t.Fatalf("expected ping error, got %v", err)
		}
	})

	t.Run("hanging ping bounded by timeout", func(t *testing.T) {
		start := time.Now()
		err := storageReady(context.Background(), ready, func(ctx context.Context) error {
			<-ctx.Done()
			return ctx.Err()
		})
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected deadline exceeded, got %v", err)
		}
		if elapsed := time.Since(start); elapsed > readyzPingTimeout+time.Second {
			t.Fatalf("storageReady took %v, want ~%v", elapsed, readyzPingTimeout)
		}
	})

	// lib/pq observes only its connect_timeout while it is establishing a connection, so
	// a ping to an unreachable or wedged database ignores the context and returns after
	// connect_timeout — 10s. The readiness deadline has to hold without the ping's help.
	t.Run("ping that ignores its context is still bounded", func(t *testing.T) {
		start := time.Now()
		err := storageReady(context.Background(), ready, func(context.Context) error {
			time.Sleep(10 * time.Second)
			return nil
		})
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Fatalf("expected deadline exceeded, got %v", err)
		}
		if elapsed := time.Since(start); elapsed > readyzPingTimeout+time.Second {
			t.Fatalf("storageReady took %v, want ~%v", elapsed, readyzPingTimeout)
		}
	})

	t.Run("request cancellation returns without waiting for the ping", func(t *testing.T) {
		parent, cancel := context.WithCancel(context.Background())
		go func() {
			time.Sleep(50 * time.Millisecond)
			cancel()
		}()

		start := time.Now()
		err := storageReady(parent, ready, func(context.Context) error {
			time.Sleep(10 * time.Second)
			return nil
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected canceled, got %v", err)
		}
		if elapsed := time.Since(start); elapsed > time.Second {
			t.Fatalf("storageReady took %v after cancellation, want a prompt return", elapsed)
		}
	})

	t.Run("cancellation reaches the ping", func(t *testing.T) {
		parent, cancel := context.WithCancel(context.Background())
		cancel()

		err := storageReady(parent, ready, func(ctx context.Context) error { return ctx.Err() })
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("ping did not see the cancelled request context, got %v", err)
		}
	})

	t.Run("not ready skips ping", func(t *testing.T) {
		notReady := make(chan struct{})
		err := storageReady(context.Background(), notReady, func(context.Context) error {
			t.Error("ping must not run before backend is ready")
			return nil
		})
		if err == nil {
			t.Fatal("expected error when backend is not ready")
		}
	})
}

type unreachableBackend struct {
	storage.Backend
}

func (unreachableBackend) List(context.Context, string, string, storage.ListOptions) ([]runtime.Object, string, int64, error) {
	return nil, "", 0, errors.New("backend unreachable")
}

func (unreachableBackend) Watch(context.Context, string, string, storage.WatchOptions) (watch.Interface, error) {
	return nil, errors.New("backend unreachable")
}

func TestNewCaches_BuildsOneStorePerResourceAndStops(t *testing.T) {
	t.Parallel()

	s := New(Config{WatchCache: true})
	caches, err := s.newCaches(unreachableBackend{}, V1Alpha1Resources)
	if err != nil {
		t.Fatalf("newCaches: %v", err)
	}
	t.Cleanup(s.stopCaches)
	if len(caches) != len(V1Alpha1Resources) {
		t.Fatalf("expected %d caches, got %d", len(V1Alpha1Resources), len(caches))
	}
	for _, res := range V1Alpha1Resources {
		if caches[res.Resource] == nil {
			t.Fatalf("missing cache for %s", res.Resource)
		}
	}

	s.markCachesBuilt()
	if err := s.cachesReadiness(); err == nil {
		t.Fatal("caches that cannot reach the backend must not be ready")
	}
}

func TestResourceStorageWithCaches_AttachesCache(t *testing.T) {
	t.Parallel()

	s := New(Config{WatchCache: true})
	caches, err := s.newCaches(unreachableBackend{}, V1PreAlpha1Resources)
	if err != nil {
		t.Fatalf("newCaches: %v", err)
	}
	t.Cleanup(s.stopCaches)

	out := resourceStorageWithCaches(unreachableBackend{}, NewRegistryTypeConverter(), V1PreAlpha1Resources, mustResourceSchemas(V1PreAlpha1Resources), nil, nil, caches)
	if len(out) != 2*len(V1PreAlpha1Resources) {
		t.Fatalf("expected %d storages, got %d", 2*len(V1PreAlpha1Resources), len(out))
	}
}
