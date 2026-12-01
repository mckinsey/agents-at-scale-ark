//go:build integration
// +build integration

/* Copyright 2025. McKinsey & Company */

package postgresql

import (
	"database/sql"
	"errors"
	"fmt"
	"testing"
	"time"

	"mckinsey.com/ark/internal/storage"
)

func lockedObject(e *edgeEnv, name string, rv int64) *integrationTestObject {
	o := &integrationTestObject{APIVersion: "ark.mckinsey.com/v1alpha1", Kind: e.kind}
	o.Metadata.Name = name
	o.Metadata.Namespace = e.ns
	o.Metadata.UID = "uid-" + name
	o.Metadata.ResourceVersion = fmt.Sprintf("%d", rv)
	o.Spec = map[string]interface{}{"k": "changed"}
	o.Status = map[string]interface{}{"phase": "changed"}
	return o
}

func holdRowLock(t *testing.T, e *edgeEnv, name string) *sql.Tx {
	t.Helper()
	tx, err := e.backend.db.BeginTx(e.ctx, nil)
	if err != nil {
		t.Fatalf("begin: %v", err)
	}
	if _, err := tx.ExecContext(e.ctx, "SELECT 1 FROM resources WHERE kind = $1 AND namespace = $2 AND name = $3 FOR UPDATE", e.kind, e.ns, name); err != nil {
		t.Fatalf("lock: %v", err)
	}
	release := time.AfterFunc(5*time.Second, func() { _ = tx.Rollback() })
	t.Cleanup(func() {
		release.Stop()
		_ = tx.Rollback()
	})
	return tx
}

func TestWriteLockWaitIsBounded_Integration(t *testing.T) {
	cases := map[string]func(e *edgeEnv, rv int64) error{
		"update": func(e *edgeEnv, rv int64) error {
			return e.backend.Update(e.ctx, e.kind, e.ns, "target", lockedObject(e, "target", rv))
		},
		"update-status": func(e *edgeEnv, rv int64) error {
			return e.backend.UpdateStatus(e.ctx, e.kind, e.ns, "target", lockedObject(e, "target", rv))
		},
		"delete": func(e *edgeEnv, rv int64) error {
			return e.backend.Delete(e.ctx, e.kind, e.ns, "target")
		},
	}
	for name, write := range cases {
		write := write
		t.Run(name, func(t *testing.T) {
			e := newEdgeEnv(t, "LockBound"+name)
			now := time.Now()
			rv := e.insertAt(t, "target", "uid-target", now, now)
			tx := holdRowLock(t, e, "target")

			start := time.Now()
			err := write(e, rv)
			waited := time.Since(start)

			if err == nil {
				t.Fatalf("write succeeded after waiting %v; want a lock timeout", waited)
			}
			if !errors.Is(err, storage.ErrWriteLockTimeout) {
				t.Fatalf("error = %v; want ErrWriteLockTimeout", err)
			}
			if waited > writeLockTimeout+time.Second {
				t.Fatalf("write waited %v; bound is %v", waited, writeLockTimeout)
			}
			_ = tx.Rollback()
			var gotRV int64
			if err := e.backend.db.QueryRowContext(e.ctx,
				"SELECT resource_version FROM resources WHERE kind = $1 AND namespace = $2 AND name = 'target'", e.kind, e.ns).Scan(&gotRV); err != nil {
				t.Fatalf("read: %v", err)
			}
			if gotRV != rv {
				t.Fatalf("row changed to rv=%d after a timed-out write; want unchanged rv=%d", gotRV, rv)
			}
		})
	}
}

func TestCreateLockWaitIsBounded_Integration(t *testing.T) {
	e := newEdgeEnv(t, "LockBoundCreate")
	tx, err := e.backend.db.BeginTx(e.ctx, nil)
	if err != nil {
		t.Fatalf("begin: %v", err)
	}
	release := time.AfterFunc(5*time.Second, func() { _ = tx.Rollback() })
	t.Cleanup(func() {
		release.Stop()
		_ = tx.Rollback()
	})
	if _, err := tx.ExecContext(e.ctx,
		`INSERT INTO resources (kind, namespace, name, uid, spec) VALUES ($1, $2, 'dup', 'uid-first', '{}'::jsonb)`, e.kind, e.ns); err != nil {
		t.Fatalf("first insert: %v", err)
	}

	o := lockedObject(e, "dup", 0)
	o.Metadata.UID = "uid-second"
	start := time.Now()
	err = e.backend.Create(e.ctx, e.kind, e.ns, "dup", o)
	waited := time.Since(start)

	if !errors.Is(err, storage.ErrWriteLockTimeout) {
		t.Fatalf("error = %v after %v; want ErrWriteLockTimeout", err, waited)
	}
	if waited > writeLockTimeout+time.Second {
		t.Fatalf("create waited %v; bound is %v", waited, writeLockTimeout)
	}
}

func TestWatchResumeDeliversWriteThatWaitedBelowBound_Integration(t *testing.T) {
	e := newEdgeEnv(t, "LockBoundDelivered")
	now := time.Now()
	blockedRV := e.insertAt(t, "blocked", "uid-blocked", now, now)
	tx := holdRowLock(t, e, "blocked")

	done := make(chan error, 1)
	go func() {
		done <- e.backend.Update(e.ctx, e.kind, e.ns, "blocked", lockedObject(e, "blocked", blockedRV))
	}()

	time.Sleep(300 * time.Millisecond)
	var lastFillerRV int64
	for i := 0; i < 3; i++ {
		n := time.Now()
		lastFillerRV = e.insertAt(t, fmt.Sprintf("filler-%d", i), fmt.Sprintf("uid-filler-%d", i), n, n)
		time.Sleep(400 * time.Millisecond)
	}
	if err := tx.Rollback(); err != nil {
		t.Fatalf("rollback: %v", err)
	}
	if err := <-done; err != nil {
		t.Fatalf("update that waited below the bound failed: %v", err)
	}

	got := drainNames(e.watchFrom(t, lastFillerRV), 1500*time.Millisecond)
	for _, n := range got {
		if n == "blocked" {
			return
		}
	}
	t.Fatalf("update that waited for a lock was not delivered after resume; events: %v", got)
}
