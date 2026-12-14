//go:build integration
// +build integration

/* Copyright 2025. McKinsey & Company */

package postgresql

import (
	"fmt"
	"sort"
	"testing"
	"time"

	"k8s.io/apimachinery/pkg/watch"
)

func drainNames(w watch.Interface, idle time.Duration) []string {
	var names []string
	for {
		select {
		case ev, ok := <-w.ResultChan():
			if !ok {
				return names
			}
			if obj, _ := ev.Object.(*integrationTestObject); obj != nil && ev.Type != watch.Bookmark {
				names = append(names, obj.Metadata.Name)
			}
		case <-time.After(idle):
			return names
		}
	}
}

func TestWatchResumeReplayWindow_SkipsObjectsOlderThanWindow_Integration(t *testing.T) {
	e := newEdgeEnv(t, "ReplayWindowOldResource")
	now := time.Now()
	for i := 0; i < 300; i++ {
		at := now.Add(-time.Minute)
		e.insertAt(t, fmt.Sprintf("old-%d", i), fmt.Sprintf("uid-old-%d", i), at, at)
	}
	startRV := e.insertAt(t, "client-last", "uid-client-last", now, now)
	for i := 0; i < 3; i++ {
		e.insertAt(t, fmt.Sprintf("new-%d", i), fmt.Sprintf("uid-new-%d", i), time.Now(), time.Now())
	}

	got := drainNames(e.watchFrom(t, startRV), 1500*time.Millisecond)
	sort.Strings(got)

	want := []string{"client-last", "new-0", "new-1", "new-2"}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("replayed %d events %v; want %v", len(got), got, want)
	}
}

func TestWatchResumeReplayWindow_KeepsRecentRowsFarBelowResumePoint_Integration(t *testing.T) {
	e := newEdgeEnv(t, "ReplayWindowRecentResource")
	now := time.Now()
	e.insertAt(t, "recent-low", "uid-recent-low", now, now)
	if _, err := e.backend.db.ExecContext(e.ctx,
		"SELECT nextval('resources_resource_version_seq') FROM generate_series(1, $1)", relistLookbackRVs*3); err != nil {
		t.Fatalf("advance rv sequence: %v", err)
	}
	startRV := e.insertAt(t, "client-last", "uid-client-last", now, now)

	got := drainNames(e.watchFrom(t, startRV), 1500*time.Millisecond)
	sort.Strings(got)

	want := []string{"client-last", "recent-low"}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("replayed %v; want %v", got, want)
	}
}
