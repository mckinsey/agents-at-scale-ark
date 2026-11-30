//go:build integration
// +build integration

/* Copyright 2025. McKinsey & Company */

package postgresql

import (
	"context"
	"strconv"
	"testing"
	"time"

	"k8s.io/apimachinery/pkg/watch"

	"mckinsey.com/ark/internal/storage"
)

func TestWatchResumeEventTypes_Integration(t *testing.T) {
	const (
		testNS   = "integration-test"
		testKind = "ResumeModifiedResource"
	)

	setup := func(t *testing.T) (*PostgreSQLBackend, context.Context) {
		t.Helper()
		backend, err := New(testConfig(t), &integrationMockConverter{})
		if err != nil {
			t.Fatalf("create backend: %v", err)
		}
		backend.StartWALConsumer()
		ctx, cancel := context.WithCancel(context.Background())
		clean := func() {
			_, _ = backend.db.ExecContext(context.Background(), "DELETE FROM resources WHERE kind = $1 AND namespace = $2", testKind, testNS)
		}
		clean()
		t.Cleanup(func() {
			cancel()
			clean()
			backend.Close()
		})
		return backend, ctx
	}

	mkObj := func(name, uid string) *integrationTestObject {
		obj := &integrationTestObject{APIVersion: "ark.mckinsey.com/v1alpha1", Kind: testKind}
		obj.Metadata.Name = name
		obj.Metadata.Namespace = testNS
		obj.Metadata.UID = uid
		obj.Spec = map[string]interface{}{"k": "v"}
		return obj
	}

	maxRV := func(t *testing.T, backend *PostgreSQLBackend, ctx context.Context) int64 {
		t.Helper()
		var rv int64
		if err := backend.db.QueryRowContext(ctx,
			"SELECT COALESCE(MAX(resource_version), 0) FROM resources WHERE kind = $1 AND namespace = $2",
			testKind, testNS).Scan(&rv); err != nil {
			t.Fatalf("read max resourceVersion: %v", err)
		}
		return rv
	}

	bump := func(t *testing.T, backend *PostgreSQLBackend, ctx context.Context, name string) {
		t.Helper()
		if _, err := backend.db.ExecContext(ctx,
			"UPDATE resources SET resource_version = nextval('resources_resource_version_seq'), updated_at = NOW() WHERE kind = $1 AND namespace = $2 AND name = $3",
			testKind, testNS, name); err != nil {
			t.Fatalf("update %s: %v", name, err)
		}
	}

	firstTypes := func(t *testing.T, w watch.Interface, names ...string) map[string]watch.EventType {
		t.Helper()
		want := map[string]bool{}
		for _, n := range names {
			want[n] = true
		}
		got := map[string]watch.EventType{}
		deadline := time.After(15 * time.Second)
		for len(got) < len(want) {
			select {
			case ev, ok := <-w.ResultChan():
				if !ok {
					t.Fatalf("watch closed early; got %v", got)
				}
				obj, _ := ev.Object.(*integrationTestObject)
				if obj == nil || !want[obj.Metadata.Name] {
					continue
				}
				if _, seen := got[obj.Metadata.Name]; !seen {
					got[obj.Metadata.Name] = ev.Type
				}
			case <-deadline:
				t.Fatalf("timeout; got %v, want names %v", got, names)
			}
		}
		return got
	}

	t.Run("update after resume of an object created before resume is Modified", func(t *testing.T) {
		backend, ctx := setup(t)
		if err := backend.Create(ctx, testKind, testNS, "joao", mkObj("joao", "uid-joao")); err != nil {
			t.Fatalf("create joao: %v", err)
		}
		resumeRV := maxRV(t, backend, ctx)
		time.Sleep(20 * time.Millisecond)
		bump(t, backend, ctx, "joao")

		w, err := backend.Watch(ctx, testKind, testNS, storage.WatchOptions{ResourceVersion: strconv.FormatInt(resumeRV, 10)})
		if err != nil {
			t.Fatalf("watch: %v", err)
		}
		defer w.Stop()

		if got := firstTypes(t, w, "joao")["joao"]; got != watch.Modified {
			t.Errorf("joao updated after resume point emitted as %q, want Modified", got)
		}
	})

	t.Run("object created after resume is Added", func(t *testing.T) {
		backend, ctx := setup(t)
		if err := backend.Create(ctx, testKind, testNS, "maria", mkObj("maria", "uid-maria")); err != nil {
			t.Fatalf("create maria: %v", err)
		}
		resumeRV := maxRV(t, backend, ctx)
		time.Sleep(resumeTimeSlack + 100*time.Millisecond)
		if err := backend.Create(ctx, testKind, testNS, "pedro", mkObj("pedro", "uid-pedro")); err != nil {
			t.Fatalf("create pedro: %v", err)
		}

		w, err := backend.Watch(ctx, testKind, testNS, storage.WatchOptions{ResourceVersion: strconv.FormatInt(resumeRV, 10)})
		if err != nil {
			t.Fatalf("watch: %v", err)
		}
		defer w.Stop()

		if got := firstTypes(t, w, "pedro")["pedro"]; got != watch.Added {
			t.Errorf("pedro created after resume point emitted as %q, want Added", got)
		}
	})
}
