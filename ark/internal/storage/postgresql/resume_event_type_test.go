/* Copyright 2025. McKinsey & Company */

package postgresql

import (
	"testing"
	"time"

	"k8s.io/apimachinery/pkg/watch"
)

func TestResumeEventType(t *testing.T) {
	t.Parallel()
	resumeAt := time.Date(2026, 1, 1, 10, 0, 5, 0, time.UTC)
	before := resumeAt.Add(-5 * time.Second)
	after := resumeAt.Add(3 * time.Second)

	tests := []struct {
		name          string
		startRV       int64
		resumeAtKnown bool
		rv            int64
		deleted       bool
		uidNew        bool
		createdAt     time.Time
		want          watch.EventType
	}{
		{"update after resume of object created before resume -> Modified", 100, true, 105, false, true, before, watch.Modified},
		{"object created after resume -> Added", 100, true, 105, false, true, after, watch.Added},
		{"object created exactly at resume time -> Added", 100, true, 105, false, true, resumeAt, watch.Added},
		{"resume time unknown keeps Added", 100, false, 105, false, true, before, watch.Added},
		{"replay-all (startRV 0) first sighting -> Added", 0, false, 105, false, true, before, watch.Added},
		{"already seen uid after resume -> Modified", 100, true, 105, false, false, after, watch.Modified},
		{"row at or below startRV -> Modified", 100, true, 95, false, true, after, watch.Modified},
		{"deletion after resume -> Deleted", 100, true, 105, true, true, before, watch.Deleted},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			w := &postgresWatcher{startRV: tc.startRV, resumeAt: resumeAt, resumeAtKnown: tc.resumeAtKnown}
			if got := w.resumeEventType(tc.rv, tc.deleted, tc.uidNew, tc.createdAt); got != tc.want {
				t.Errorf("resumeEventType = %v, want %v", got, tc.want)
			}
		})
	}
}
