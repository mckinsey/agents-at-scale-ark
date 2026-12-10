/* Copyright 2025. McKinsey & Company */

package cacheradapter

import (
	"strconv"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus/testutil"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/watch"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
)

func agentAt(name string, rv uint64) *arkv1alpha1.Agent {
	a := &arkv1alpha1.Agent{}
	a.Name = name
	a.ResourceVersion = strconv.FormatUint(rv, 10)
	return a
}

func initialEnd(rv uint64) *arkv1alpha1.Agent {
	a := agentAt("", rv)
	a.Annotations = map[string]string{metav1.InitialEventsAnnotationKey: "true"}
	return a
}

func nextEvent(t *testing.T, w watch.Interface) (watch.Event, bool) {
	t.Helper()
	select {
	case ev, ok := <-w.ResultChan():
		return ev, ok
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for an event")
		return watch.Event{}, false
	}
}

func TestOrderGuard_ForwardsAscendingEvents(t *testing.T) {
	t.Parallel()
	inner := watch.NewFake()
	g := newOrderGuard(inner, "Agent", 0, false)
	defer g.Stop()

	go func() {
		inner.Add(agentAt("a", 5))
		inner.Add(agentAt("b", 6))
		inner.Action(watch.Bookmark, initialEnd(6))
		inner.Modify(agentAt("a", 9))
		inner.Add(agentAt("c", 12))
	}()
	for i := 0; i < 5; i++ {
		if ev, ok := nextEvent(t, g); !ok || ev.Type == watch.Error {
			t.Fatalf("event %d: unexpected %v ok=%v", i, ev.Type, ok)
		}
	}
}

func TestOrderGuard_LateRowAfterInitialEventsExpiresTheWatch(t *testing.T) {
	t.Parallel()
	inner := watch.NewFake()
	g := newOrderGuard(inner, "Agent", 0, false)
	defer g.Stop()

	go func() {
		inner.Add(agentAt("a", 5))
		inner.Action(watch.Bookmark, initialEnd(5))
		inner.Add(agentAt("early", 11))
		inner.Add(agentAt("late", 10))
	}()
	for i := 0; i < 3; i++ {
		nextEvent(t, g)
	}
	ev, ok := nextEvent(t, g)
	if !ok || ev.Type != watch.Error {
		t.Fatalf("expected an Error event for the late row, got %v ok=%v", ev.Type, ok)
	}
	status, isStatus := ev.Object.(*metav1.Status)
	if !isStatus || !apierrors.IsResourceExpired(&apierrors.StatusError{ErrStatus: *status}) {
		t.Fatalf("expected a 410 Expired status, got %#v", ev.Object)
	}
	if _, ok := nextEvent(t, g); ok {
		t.Fatal("the watch must close after the expiry")
	}
}

func TestOrderGuard_DuplicateOfSeenRowIsNotLate(t *testing.T) {
	t.Parallel()
	inner := watch.NewFake()
	g := newOrderGuard(inner, "Agent", 0, false)
	defer g.Stop()

	go func() {
		inner.Add(agentAt("a", 5))
		inner.Add(agentAt("b", 8))
		inner.Action(watch.Bookmark, initialEnd(8))
		inner.Add(agentAt("a", 5))
		inner.Add(agentAt("c", 9))
	}()
	for i := 0; i < 5; i++ {
		if ev, ok := nextEvent(t, g); !ok || ev.Type == watch.Error {
			t.Fatalf("event %d: a replayed row must not expire the watch, got %v ok=%v", i, ev.Type, ok)
		}
	}
}

func TestOrderGuard_ResumeIgnoresReplayAtOrBelowStartRV(t *testing.T) {
	t.Parallel()
	inner := watch.NewFake()
	g := newOrderGuard(inner, "Agent", 100, true)
	defer g.Stop()

	go func() {
		inner.Add(agentAt("replayed", 97))
		inner.Add(agentAt("new", 101))
	}()
	for i := 0; i < 2; i++ {
		if ev, ok := nextEvent(t, g); !ok || ev.Type == watch.Error {
			t.Fatalf("event %d: unexpected %v ok=%v", i, ev.Type, ok)
		}
	}
}

func TestOrderGuard_StopStopsTheInnerWatch(t *testing.T) {
	t.Parallel()
	inner := watch.NewFake()
	g := newOrderGuard(inner, "Agent", 0, false)
	g.Stop()
	if !inner.IsStopped() {
		t.Fatal("stopping the guard must stop the inner watch")
	}
}

func TestOrderGuard_CountsExpirations(t *testing.T) {
	t.Parallel()
	const kind = "ExpirationMetricKind"
	inner := watch.NewFake()
	g := newOrderGuard(inner, kind, 0, true)
	defer g.Stop()

	go func() {
		inner.Add(agentAt("a", 20))
		inner.Add(agentAt("late", 10))
	}()
	nextEvent(t, g)
	if ev, _ := nextEvent(t, g); ev.Type != watch.Error {
		t.Fatalf("expected an Error event, got %v", ev.Type)
	}
	if got := testutil.ToFloat64(orderGuardExpirations.WithLabelValues(kind)); got != 1 {
		t.Fatalf("expected 1 expiration counted, got %v", got)
	}
}
