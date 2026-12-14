/* Copyright 2025. McKinsey & Company */

package postgresql

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/lib/pq"

	"mckinsey.com/ark/internal/storage"
)

const (
	writeLockTimeout    = 2 * time.Second
	writeLockAttempts   = 3
	writeLockRetryDelay = 100 * time.Millisecond
)

func isLockTimeout(err error) bool {
	var pgErr *pq.Error
	return errors.As(err, &pgErr) && pgErr.Code == "55P03"
}

func retryLockTimeout(ctx context.Context, kind string, write func() error) error {
	for attempt := 1; ; attempt++ {
		err := write()
		if !isLockTimeout(err) {
			return err
		}
		writeLockTimeouts.WithLabelValues(kind).Inc()
		if attempt == writeLockAttempts {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(writeLockRetryDelay):
		}
	}
}

func wrapWriteError(err error, action string) error {
	if isLockTimeout(err) {
		return fmt.Errorf("failed to %s: %w", action, storage.ErrWriteLockTimeout)
	}
	return fmt.Errorf("failed to %s: %w", action, err)
}
