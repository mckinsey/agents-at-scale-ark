//go:build integration
// +build integration

/* Copyright 2025. McKinsey & Company */

package postgresql

import (
	"context"
	"fmt"
	"strconv"
	"sync"
	"testing"
	"time"

	"k8s.io/apimachinery/pkg/watch"

	"mckinsey.com/ark/internal/storage"
)

type edgeEnv struct {
	backend *PostgreSQLBackend
	ctx     context.Context
	kind    string
	ns      string
}

func newEdgeEnv(t *testing.T, kind string) *edgeEnv {
	t.Helper()
	backend, err := New(testConfig(t), &integrationMockConverter{})
	if err != nil {
		t.Fatalf("create backend: %v", err)
	}
	backend.StartWALConsumer()
	ctx, cancel := context.WithCancel(context.Background())
	e := &edgeEnv{backend: backend, ctx: ctx, kind: kind, ns: "integration-test"}
	clean := func() {
		_, _ = backend.db.ExecContext(context.Background(), "DELETE FROM resources WHERE kind = $1 AND namespace = $2", kind, e.ns)
	}
	clean()
	t.Cleanup(func() {
		cancel()
		clean()
		backend.Close()
	})
	return e
}

func (e *edgeEnv) insertAt(t *testing.T, name, uid string, createdAt, updatedAt time.Time) int64 {
	t.Helper()
	var rv int64
	err := e.backend.db.QueryRowContext(e.ctx, `
		INSERT INTO resources (kind, namespace, name, uid, spec, created_at, updated_at)
		VALUES ($1, $2, $3, $4, '{"k":"v"}'::jsonb, $5, $6)
		RETURNING resource_version`,
		e.kind, e.ns, name, uid, createdAt, updatedAt).Scan(&rv)
	if err != nil {
		t.Fatalf("insert %s: %v", name, err)
	}
	return rv
}

func (e *edgeEnv) bump(t *testing.T, name string) int64 {
	t.Helper()
	var rv int64
	err := e.backend.db.QueryRowContext(e.ctx, `
		UPDATE resources SET resource_version = nextval('resources_resource_version_seq'), updated_at = NOW()
		WHERE kind = $1 AND namespace = $2 AND name = $3 AND deleted_at IS NULL
		RETURNING resource_version`, e.kind, e.ns, name).Scan(&rv)
	if err != nil {
		t.Fatalf("bump %s: %v", name, err)
	}
	return rv
}

func (e *edgeEnv) watchFrom(t *testing.T, rv int64) watch.Interface {
	t.Helper()
	w, err := e.backend.Watch(e.ctx, e.kind, e.ns, storage.WatchOptions{ResourceVersion: strconv.FormatInt(rv, 10)})
	if err != nil {
		t.Fatalf("watch from %d: %v", rv, err)
	}
	t.Cleanup(w.Stop)
	return w
}

func firstEventTypes(t *testing.T, w watch.Interface, uids ...string) map[string]watch.EventType {
	t.Helper()
	want := map[string]bool{}
	for _, u := range uids {
		want[u] = true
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
			if obj == nil || !want[obj.Metadata.UID] {
				continue
			}
			if _, seen := got[obj.Metadata.UID]; !seen {
				got[obj.Metadata.UID] = ev.Type
			}
		case <-deadline:
			t.Fatalf("timeout; got %v, want uids %v", got, uids)
		}
	}
	return got
}

func TestWatchResumeEdge_ClockSkewWithinSlack_Integration(t *testing.T) {
	e := newEdgeEnv(t, "EdgeSkewResource")
	base := time.Now().Add(-time.Minute).Truncate(time.Millisecond)

	e.insertAt(t, "p", "uid-p", base.Add(time.Millisecond), base.Add(time.Millisecond))
	resumeRV := e.insertAt(t, "b", "uid-b", base, base)
	e.bump(t, "p")

	got := firstEventTypes(t, e.watchFrom(t, resumeRV), "uid-p")
	if got["uid-p"] != watch.Modified {
		t.Errorf("object created 1ms after the resume row's timestamp but at a lower rv emitted as %q, want Modified", got["uid-p"])
	}
}

func TestWatchResumeEdge_ObjectCreatedPastSlackIsAdded_Integration(t *testing.T) {
	e := newEdgeEnv(t, "EdgePastSlackResource")
	base := time.Now().Add(-time.Minute).Truncate(time.Millisecond)

	resumeRV := e.insertAt(t, "b", "uid-b", base, base)
	late := base.Add(resumeTimeSlack + time.Second)
	e.insertAt(t, "late", "uid-late", late, late)

	got := firstEventTypes(t, e.watchFrom(t, resumeRV), "uid-late")
	if got["uid-late"] != watch.Added {
		t.Errorf("object created %v after the resume row emitted as %q, want Added", resumeTimeSlack+time.Second, got["uid-late"])
	}
}

func TestWatchResumeEdge_NewObjectInAmbiguityWindow_Integration(t *testing.T) {
	e := newEdgeEnv(t, "EdgeAmbiguityResource")
	base := time.Now().Add(-time.Minute).Truncate(time.Millisecond)

	resumeRV := e.insertAt(t, "base", "uid-base", base, base)
	e.insertAt(t, "pedro", "uid-pedro", base.Add(3*time.Second), base.Add(3*time.Second))
	e.insertAt(t, "w", "uid-w", base.Add(5*time.Second), base.Add(5*time.Second))
	e.insertAt(t, "x", "uid-x", base.Add(20*time.Second), base.Add(20*time.Second))
	e.bump(t, "pedro")
	e.bump(t, "base")

	got := firstEventTypes(t, e.watchFrom(t, resumeRV), "uid-pedro", "uid-w", "uid-x", "uid-base")
	if got["uid-base"] != watch.Modified {
		t.Errorf("base emitted as %q, want Modified", got["uid-base"])
	}
	if got["uid-x"] != watch.Added {
		t.Errorf("x (created well after the nearest surviving row) emitted as %q, want Added", got["uid-x"])
	}
	if got["uid-pedro"] != watch.Modified {
		t.Errorf("pedro (new, created before the nearest surviving row, since overwritten) emitted as %q, want Modified (safe side)", got["uid-pedro"])
	}
	if got["uid-w"] != watch.Modified {
		t.Errorf("w (new, is the nearest surviving row itself) emitted as %q, want Modified (inside the slack)", got["uid-w"])
	}
}

func TestWatchResumeEdge_DeleteAndRecreate_Integration(t *testing.T) {
	e := newEdgeEnv(t, "EdgeRecreateResource")
	obj := func(uid string) *integrationTestObject {
		o := &integrationTestObject{APIVersion: "ark.mckinsey.com/v1alpha1", Kind: e.kind}
		o.Metadata.Name = "same"
		o.Metadata.Namespace = e.ns
		o.Metadata.UID = uid
		o.Spec = map[string]interface{}{"k": "v"}
		return o
	}
	if err := e.backend.Create(e.ctx, e.kind, e.ns, "same", obj("uid-old")); err != nil {
		t.Fatalf("create old: %v", err)
	}
	var resumeRV int64
	if err := e.backend.db.QueryRowContext(e.ctx, "SELECT MAX(resource_version) FROM resources WHERE kind = $1 AND namespace = $2", e.kind, e.ns).Scan(&resumeRV); err != nil {
		t.Fatalf("read rv: %v", err)
	}
	time.Sleep(resumeTimeSlack + 100*time.Millisecond)
	if err := e.backend.Delete(e.ctx, e.kind, e.ns, "same"); err != nil {
		t.Fatalf("delete: %v", err)
	}
	time.Sleep(resumeTimeSlack + 100*time.Millisecond)
	if err := e.backend.Create(e.ctx, e.kind, e.ns, "same", obj("uid-new")); err != nil {
		t.Fatalf("create new: %v", err)
	}

	w := e.watchFrom(t, resumeRV)
	got := map[string]watch.EventType{}
	deadline := time.After(15 * time.Second)
	for got["uid-new"] == "" {
		select {
		case ev, ok := <-w.ResultChan():
			if !ok {
				t.Fatalf("watch closed early; got %v", got)
			}
			o, _ := ev.Object.(*integrationTestObject)
			if o == nil {
				continue
			}
			if _, seen := got[o.Metadata.UID]; !seen {
				got[o.Metadata.UID] = ev.Type
			}
		case <-deadline:
			t.Fatalf("timeout; got %v", got)
		}
	}
	if got["uid-new"] != watch.Added {
		t.Errorf("recreated object (new uid) emitted as %q, want Added", got["uid-new"])
	}
	if got["uid-old"] != "" && got["uid-old"] != watch.Deleted {
		t.Errorf("old uid emitted as %q, want Deleted", got["uid-old"])
	}
	t.Logf("events by uid: %v", got)
}

func TestWatchResumeEdge_MeasureNaturalSkew_Integration(t *testing.T) {
	e := newEdgeEnv(t, "EdgeMeasureResource")
	const writers, perWriter = 16, 200

	var wg sync.WaitGroup
	for w := 0; w < writers; w++ {
		wg.Add(1)
		go func(w int) {
			defer wg.Done()
			for i := 0; i < perWriter; i++ {
				name := fmt.Sprintf("w%d-%d", w, i)
				o := &integrationTestObject{APIVersion: "ark.mckinsey.com/v1alpha1", Kind: e.kind}
				o.Metadata.Name = name
				o.Metadata.Namespace = e.ns
				o.Metadata.UID = "uid-" + name
				o.Spec = map[string]interface{}{"k": "v"}
				if err := e.backend.Create(e.ctx, e.kind, e.ns, name, o); err != nil {
					t.Errorf("create %s: %v", name, err)
					return
				}
			}
		}(w)
	}
	wg.Wait()

	rows, err := e.backend.db.QueryContext(e.ctx,
		"SELECT created_at FROM resources WHERE kind = $1 AND namespace = $2 ORDER BY resource_version", e.kind, e.ns)
	if err != nil {
		t.Fatalf("read rows: %v", err)
	}
	defer func() { _ = rows.Close() }()

	var runningMax time.Time
	var maxSkew time.Duration
	inversions, total := 0, 0
	for rows.Next() {
		var c time.Time
		if err := rows.Scan(&c); err != nil {
			t.Fatalf("scan: %v", err)
		}
		total++
		if !runningMax.IsZero() && c.Before(runningMax) {
			inversions++
			if d := runningMax.Sub(c); d > maxSkew {
				maxSkew = d
			}
		}
		if c.After(runningMax) {
			runningMax = c
		}
	}
	t.Logf("rows=%d inversions(created_at goes backwards in rv order)=%d max skew=%v", total, inversions, maxSkew)
	if maxSkew >= resumeTimeSlack/2 {
		t.Errorf("max created_at skew %v is within a factor of two of resumeTimeSlack %v; raise the slack", maxSkew, resumeTimeSlack)
	}
}
