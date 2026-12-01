/* Copyright 2025. McKinsey & Company */

package postgresql

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

const (
	resumeTimeSlack    = time.Second
	resumeReplayWindow = 5 * time.Second
)

func (p *PostgreSQLBackend) resumeTime(ctx context.Context, startRV int64) (time.Time, bool) {
	if startRV <= 0 {
		return time.Time{}, false
	}
	var updatedAt time.Time
	err := p.db.QueryRowContext(ctx,
		`SELECT updated_at FROM resources WHERE resource_version >= $1 ORDER BY resource_version ASC LIMIT 1`,
		startRV).Scan(&updatedAt)
	if err != nil {
		return time.Time{}, false
	}
	return updatedAt, true
}

func (p *PostgreSQLBackend) resumeReplayFloor(ctx context.Context, startRV int64) int64 {
	fallback := startRV - relistLookbackRVs
	if fallback < 0 {
		fallback = 0
	}
	if startRV <= 0 {
		return 0
	}
	var anchor time.Time
	err := p.db.QueryRowContext(ctx,
		`SELECT updated_at FROM resources WHERE resource_version <= $1 ORDER BY resource_version DESC LIMIT 1`,
		startRV).Scan(&anchor)
	if err != nil {
		return fallback
	}
	var floor int64
	err = p.db.QueryRowContext(ctx,
		`SELECT resource_version FROM resources WHERE resource_version <= $1 AND updated_at < $2 ORDER BY resource_version DESC LIMIT 1`,
		startRV, anchor.Add(-resumeReplayWindow)).Scan(&floor)
	if errors.Is(err, sql.ErrNoRows) {
		return 0
	}
	if err != nil {
		return fallback
	}
	return floor
}
