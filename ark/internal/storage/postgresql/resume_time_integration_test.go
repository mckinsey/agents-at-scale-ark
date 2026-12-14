//go:build integration
// +build integration

/* Copyright 2025. McKinsey & Company */

package postgresql

import (
	"bytes"
	"context"
	"strings"
	"testing"
	"time"

	"k8s.io/klog/v2"
)

func TestResumeTime_Integration(t *testing.T) {
	const (
		testNS   = "integration-test"
		testKind = "ResumeTimeResource"
	)

	newBackend := func(t *testing.T, cfg Config) *PostgreSQLBackend {
		t.Helper()
		backend, err := New(cfg, &integrationMockConverter{})
		if err != nil {
			t.Fatalf("create backend: %v", err)
		}
		t.Cleanup(func() { backend.Close() })
		return backend
	}

	mkObj := func(name, uid string) *integrationTestObject {
		obj := &integrationTestObject{APIVersion: "ark.mckinsey.com/v1alpha1", Kind: testKind}
		obj.Metadata.Name = name
		obj.Metadata.Namespace = testNS
		obj.Metadata.UID = uid
		obj.Spec = map[string]interface{}{"k": "v"}
		return obj
	}

	cleanup := func(backend *PostgreSQLBackend) {
		_, _ = backend.db.ExecContext(context.Background(), "DELETE FROM resources WHERE kind = $1 AND namespace = $2", testKind, testNS)
	}

	rowState := func(t *testing.T, backend *PostgreSQLBackend, name string) (int64, time.Time) {
		t.Helper()
		var rv int64
		var updatedAt time.Time
		err := backend.db.QueryRowContext(context.Background(),
			"SELECT resource_version, updated_at FROM resources WHERE kind = $1 AND namespace = $2 AND name = $3",
			testKind, testNS, name).Scan(&rv, &updatedAt)
		if err != nil {
			t.Fatalf("read row %s: %v", name, err)
		}
		return rv, updatedAt
	}

	t.Run("returns updated_at of the row at startRV", func(t *testing.T) {
		backend := newBackend(t, testConfig(t))
		ctx := context.Background()
		cleanup(backend)
		t.Cleanup(func() { cleanup(backend) })

		if err := backend.Create(ctx, testKind, testNS, "at-rv", mkObj("at-rv", "uid-at-rv")); err != nil {
			t.Fatalf("create: %v", err)
		}
		rv, updatedAt := rowState(t, backend, "at-rv")

		got, ok := backend.resumeTime(ctx, rv)
		if !ok {
			t.Fatalf("resumeTime(%d) ok = false, want true", rv)
		}
		if !got.Equal(updatedAt) {
			t.Errorf("resumeTime(%d) = %v, want %v", rv, got, updatedAt)
		}
	})

	t.Run("uses the nearest higher row when startRV was overwritten", func(t *testing.T) {
		backend := newBackend(t, testConfig(t))
		ctx := context.Background()
		cleanup(backend)
		t.Cleanup(func() { cleanup(backend) })

		if err := backend.Create(ctx, testKind, testNS, "overwritten", mkObj("overwritten", "uid-overwritten")); err != nil {
			t.Fatalf("create overwritten: %v", err)
		}
		oldRV, _ := rowState(t, backend, "overwritten")
		time.Sleep(20 * time.Millisecond)
		if _, err := backend.db.ExecContext(ctx,
			"UPDATE resources SET resource_version = nextval('resources_resource_version_seq'), updated_at = NOW() WHERE kind = $1 AND namespace = $2 AND name = $3",
			testKind, testNS, "overwritten"); err != nil {
			t.Fatalf("overwrite row: %v", err)
		}
		_, bumpedAt := rowState(t, backend, "overwritten")

		got, ok := backend.resumeTime(ctx, oldRV)
		if !ok {
			t.Fatalf("resumeTime(%d) ok = false, want true", oldRV)
		}
		if !got.Equal(bumpedAt) {
			t.Errorf("resumeTime(%d) = %v, want the next higher row's %v", oldRV, got, bumpedAt)
		}
	})

	t.Run("returns false when no row exists at or above startRV", func(t *testing.T) {
		backend := newBackend(t, freshDatabaseConfig(t))

		if got, ok := backend.resumeTime(context.Background(), 5); ok {
			t.Errorf("resumeTime(5) on an empty store = (%v, true), want false", got)
		}
	})

	captureKlog := func(t *testing.T) *bytes.Buffer {
		t.Helper()
		var buf bytes.Buffer
		klog.LogToStderr(false)
		klog.SetOutput(&buf)
		t.Cleanup(func() {
			klog.Flush()
			klog.SetOutput(nil)
			klog.LogToStderr(true)
		})
		return &buf
	}

	t.Run("logs and returns false on a query failure", func(t *testing.T) {
		backend := newBackend(t, testConfig(t))
		buf := captureKlog(t)
		ctx, cancel := context.WithCancel(context.Background())
		cancel()

		if got, ok := backend.resumeTime(ctx, 5); ok {
			t.Errorf("resumeTime with cancelled ctx = (%v, true), want false", got)
		}
		klog.Flush()
		if !strings.Contains(buf.String(), "resume time lookup failed") {
			t.Errorf("expected an error log for a failed lookup, got %q", buf.String())
		}
	})

	t.Run("does not log when no row exists at or above startRV", func(t *testing.T) {
		backend := newBackend(t, freshDatabaseConfig(t))
		buf := captureKlog(t)

		backend.resumeTime(context.Background(), 5)
		klog.Flush()
		if buf.Len() != 0 {
			t.Errorf("empty resume point must not log, got %q", buf.String())
		}
	})

	t.Run("treats NULL updated_at as unknown and logs", func(t *testing.T) {
		backend := newBackend(t, testConfig(t))
		ctx := context.Background()
		cleanup(backend)
		t.Cleanup(func() { cleanup(backend) })

		if err := backend.Create(ctx, testKind, testNS, "null-ts", mkObj("null-ts", "uid-null-ts")); err != nil {
			t.Fatalf("create: %v", err)
		}
		rv, _ := rowState(t, backend, "null-ts")
		if _, err := backend.db.ExecContext(ctx,
			"UPDATE resources SET updated_at = NULL WHERE kind = $1 AND namespace = $2 AND name = $3",
			testKind, testNS, "null-ts"); err != nil {
			t.Fatalf("null updated_at: %v", err)
		}
		buf := captureKlog(t)

		if got, ok := backend.resumeTime(ctx, rv); ok {
			t.Errorf("resumeTime with NULL updated_at = (%v, true), want false", got)
		}
		klog.Flush()
		if !strings.Contains(buf.String(), "NULL updated_at") {
			t.Errorf("expected a NULL warning, got %q", buf.String())
		}
	})

	t.Run("returns false for startRV zero", func(t *testing.T) {
		backend := newBackend(t, testConfig(t))
		ctx := context.Background()
		cleanup(backend)
		t.Cleanup(func() { cleanup(backend) })

		if err := backend.Create(ctx, testKind, testNS, "any", mkObj("any", "uid-any")); err != nil {
			t.Fatalf("create: %v", err)
		}

		if got, ok := backend.resumeTime(ctx, 0); ok {
			t.Errorf("resumeTime(0) = (%v, true), want false", got)
		}
	})
}
