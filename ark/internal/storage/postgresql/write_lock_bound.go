/* Copyright 2025. McKinsey & Company */

package postgresql

import (
	"errors"
	"fmt"
	"time"

	"github.com/lib/pq"

	"mckinsey.com/ark/internal/storage"
)

const writeLockTimeout = 2 * time.Second

var (
	lockBoundCTE   = fmt.Sprintf(`WITH lb AS MATERIALIZED (SELECT set_config('lock_timeout', '%d', true)) `, writeLockTimeout.Milliseconds())
	lockBoundGuard = ` AND EXISTS (SELECT 1 FROM lb)`
)

func wrapWriteError(err error, action, kind string) error {
	var pgErr *pq.Error
	if errors.As(err, &pgErr) && pgErr.Code == "55P03" {
		writeLockTimeouts.WithLabelValues(kind).Inc()
		return fmt.Errorf("failed to %s: %w", action, storage.ErrWriteLockTimeout)
	}
	return fmt.Errorf("failed to %s: %w", action, err)
}
