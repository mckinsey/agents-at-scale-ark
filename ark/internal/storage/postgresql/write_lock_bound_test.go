/* Copyright 2025. McKinsey & Company */

package postgresql

import (
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/lib/pq"
	"github.com/prometheus/client_golang/prometheus/testutil"

	"mckinsey.com/ark/internal/storage"
)

func TestReplayWindowCoversWriteLockTimeout(t *testing.T) {
	if resumeReplayWindow < 2*writeLockTimeout+resumeTimeSlack {
		t.Fatalf("resumeReplayWindow %v must exceed 2*writeLockTimeout %v plus slack %v, or a write that waited for a lock can fall below the replay floor",
			resumeReplayWindow, 2*writeLockTimeout, resumeTimeSlack)
	}
}

func TestLockBoundCTEMatchesWriteLockTimeout(t *testing.T) {
	want := fmt.Sprintf("set_config('lock_timeout', '%d', true)", writeLockTimeout.Milliseconds())
	if !strings.Contains(lockBoundCTE, want) {
		t.Fatalf("lockBoundCTE %q does not set %q; it must follow writeLockTimeout %v", lockBoundCTE, want, writeLockTimeout)
	}
}

func TestWrapWriteErrorMapsLockTimeoutAndCounts(t *testing.T) {
	before := testutil.ToFloat64(writeLockTimeouts.WithLabelValues("WrapKind"))
	err := wrapWriteError(&pq.Error{Code: "55P03"}, "update resource", "WrapKind")
	if !errors.Is(err, storage.ErrWriteLockTimeout) {
		t.Fatalf("error = %v; want ErrWriteLockTimeout", err)
	}
	if got := testutil.ToFloat64(writeLockTimeouts.WithLabelValues("WrapKind")) - before; got != 1 {
		t.Fatalf("counter delta = %v; want 1", got)
	}
}

func TestWrapWriteErrorKeepsOtherErrors(t *testing.T) {
	cause := errors.New("boom")
	before := testutil.ToFloat64(writeLockTimeouts.WithLabelValues("WrapKind"))
	err := wrapWriteError(cause, "update resource", "WrapKind")
	if errors.Is(err, storage.ErrWriteLockTimeout) || !errors.Is(err, cause) {
		t.Fatalf("error = %v; want the original cause, not a lock timeout", err)
	}
	if got := testutil.ToFloat64(writeLockTimeouts.WithLabelValues("WrapKind")) - before; got != 0 {
		t.Fatalf("counter delta = %v; want 0", got)
	}
}
