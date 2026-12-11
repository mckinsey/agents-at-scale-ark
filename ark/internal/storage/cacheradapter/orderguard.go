/* Copyright 2025. McKinsey & Company */

package cacheradapter

import (
	"sync"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/apiserver/pkg/storage"
)

const (
	seenRVsPruneAt = 8192
	seenRVsKeep    = 4096
)

type orderGuard struct {
	inner     watch.Interface
	kind      string
	out       chan watch.Event
	done      chan struct{}
	stopOnce  sync.Once
	versioner storage.APIObjectVersioner

	floor uint64
	armed bool
	max   uint64
	seen  map[uint64]struct{}
}

var _ watch.Interface = &orderGuard{}

func newOrderGuard(inner watch.Interface, kind string, startRV uint64, armed bool) *orderGuard {
	g := &orderGuard{
		inner: inner,
		kind:  kind,
		out:   make(chan watch.Event),
		done:  make(chan struct{}),
		floor: startRV,
		armed: armed,
		max:   startRV,
		seen:  map[uint64]struct{}{},
	}
	go g.run()
	return g
}

func (g *orderGuard) ResultChan() <-chan watch.Event { return g.out }

func (g *orderGuard) Stop() {
	g.stopOnce.Do(func() {
		close(g.done)
		g.inner.Stop()
	})
}

func (g *orderGuard) run() {
	defer close(g.out)
	for {
		select {
		case <-g.done:
			return
		case ev, ok := <-g.inner.ResultChan():
			if !ok {
				return
			}
			if g.isLate(ev) {
				orderGuardExpirations.WithLabelValues(g.kind).Inc()
				g.send(watch.Event{Type: watch.Error, Object: expiredStatus()})
				g.Stop()
				return
			}
			if !g.send(ev) {
				return
			}
		}
	}
}

func (g *orderGuard) send(ev watch.Event) bool {
	select {
	case g.out <- ev:
		return true
	case <-g.done:
		return false
	}
}

// The cache assumes the backend assigns resource versions in commit order. A row that
// commits below an already-delivered resource version breaks that assumption, so the watch
// is expired and the client relists. Remove this guard once the backend guarantees commit-order
// resource versions.
func (g *orderGuard) isLate(ev watch.Event) bool {
	switch ev.Type {
	case watch.Bookmark:
		if accessor, err := meta.Accessor(ev.Object); err == nil && accessor.GetAnnotations()[metav1.InitialEventsAnnotationKey] == "true" {
			g.armed = true
		}
		return false
	case watch.Added, watch.Modified, watch.Deleted:
	default:
		return false
	}
	rv, err := g.versioner.ObjectResourceVersion(ev.Object)
	if err != nil || rv == 0 {
		return false
	}
	if rv <= g.floor {
		return false
	}
	if _, dup := g.seen[rv]; dup {
		return false
	}
	late := g.armed && rv < g.max
	g.seen[rv] = struct{}{}
	if rv > g.max {
		g.max = rv
	}
	if len(g.seen) > seenRVsPruneAt {
		for k := range g.seen {
			if k+seenRVsKeep < g.max {
				delete(g.seen, k)
			}
		}
	}
	return late
}

func expiredStatus() *metav1.Status {
	err := apierrors.NewResourceExpired("a row committed out of resource version order; the cache must be rebuilt")
	return &err.ErrStatus
}
