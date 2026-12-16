/* Copyright 2025. McKinsey & Company */

package postgresql

import (
	"context"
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

func TestWriteQueriesAreBoundedByWriteLockTimeout(t *testing.T) {
	bound := fmt.Sprintf("set_config('lock_timeout', '%d', true)", writeLockTimeout.Milliseconds())
	queries := map[string]string{
		"insertResourceSQL": insertResourceSQL,
		"updateResourceSQL": updateResourceSQL,
		"updateStatusSQL":   updateStatusSQL,
		"deleteResourceSQL": deleteResourceSQL,
	}
	for name, query := range queries {
		if !strings.HasPrefix(query, "WITH lb AS MATERIALIZED (SELECT "+bound+")") {
			t.Errorf("%s does not start with the lock bound %q; it must follow writeLockTimeout %v", name, bound, writeLockTimeout)
		}
		if !strings.Contains(query, "FROM lb") {
			t.Errorf("%s never reads lb, so Postgres may skip the lock_timeout CTE", name)
		}
	}
}

func TestWrapWriteErrorMapsLockTimeout(t *testing.T) {
	err := wrapWriteError(&pq.Error{Code: "55P03"}, "update resource")
	if !errors.Is(err, storage.ErrWriteLockTimeout) {
		t.Fatalf("error = %v; want ErrWriteLockTimeout", err)
	}
}

func TestWrapWriteErrorKeepsOtherErrors(t *testing.T) {
	cause := errors.New("boom")
	err := wrapWriteError(cause, "update resource")
	if errors.Is(err, storage.ErrWriteLockTimeout) || !errors.Is(err, cause) {
		t.Fatalf("error = %v; want the original cause, not a lock timeout", err)
	}
}

func lockTimeoutsFor(kind string) float64 {
	return testutil.ToFloat64(writeLockTimeouts.WithLabelValues(kind))
}

func TestRetryLockTimeoutRetriesUntilWriteSucceeds(t *testing.T) {
	before := lockTimeoutsFor("RetryOK")
	calls := 0
	err := retryLockTimeout(context.Background(), "RetryOK", func() error {
		calls++
		if calls == 1 {
			return &pq.Error{Code: "55P03"}
		}
		return nil
	})
	if err != nil || calls != 2 {
		t.Fatalf("error = %v, calls = %d; want nil after 2 calls", err, calls)
	}
	if got := lockTimeoutsFor("RetryOK") - before; got != 1 {
		t.Fatalf("counter delta = %v; want 1", got)
	}
}

func TestRetryLockTimeoutGivesUpAfterMaxAttempts(t *testing.T) {
	before := lockTimeoutsFor("RetryExhausted")
	calls := 0
	err := retryLockTimeout(context.Background(), "RetryExhausted", func() error {
		calls++
		return &pq.Error{Code: "55P03"}
	})
	if !errors.Is(wrapWriteError(err, "update resource"), storage.ErrWriteLockTimeout) {
		t.Fatalf("error = %v; want the lock timeout", err)
	}
	if calls != writeLockAttempts {
		t.Fatalf("calls = %d; want %d", calls, writeLockAttempts)
	}
	if got := lockTimeoutsFor("RetryExhausted") - before; got != float64(writeLockAttempts) {
		t.Fatalf("counter delta = %v; want %d", got, writeLockAttempts)
	}
}

func TestRetryLockTimeoutDoesNotRetryOtherErrors(t *testing.T) {
	cause := &pq.Error{Code: "23505"}
	calls := 0
	err := retryLockTimeout(context.Background(), "RetryOther", func() error {
		calls++
		return cause
	})
	if !errors.Is(err, cause) || calls != 1 {
		t.Fatalf("error = %v, calls = %d; want the original error after 1 call", err, calls)
	}
}

func TestRetryLockTimeoutStopsWhenContextIsDone(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	calls := 0
	err := retryLockTimeout(ctx, "RetryCanceled", func() error {
		calls++
		return &pq.Error{Code: "55P03"}
	})
	if !errors.Is(err, context.Canceled) || errors.Is(wrapWriteError(err, "update resource"), storage.ErrWriteLockTimeout) || calls != 1 {
		t.Fatalf("error = %v, calls = %d; want context.Canceled after 1 call", err, calls)
	}
}
