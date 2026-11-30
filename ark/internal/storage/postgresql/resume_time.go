/* Copyright 2025. McKinsey & Company */

package postgresql

import (
	"context"
	"time"
)

func (p *PostgreSQLBackend) resumeTime(ctx context.Context, startRV int64) (time.Time, bool) {
	if startRV <= 0 {
		return time.Time{}, false
	}
	var updatedAt time.Time
	err := p.db.QueryRowContext(ctx,
		`SELECT updated_at FROM resources WHERE resource_version <= $1 ORDER BY resource_version DESC LIMIT 1`,
		startRV).Scan(&updatedAt)
	if err != nil {
		return time.Time{}, false
	}
	return updatedAt, true
}
