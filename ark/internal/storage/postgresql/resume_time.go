/* Copyright 2025. McKinsey & Company */

package postgresql

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"k8s.io/klog/v2"
)

const (
	resumeTimeSlack    = time.Second
	resumeReplayWindow = 5 * time.Second
)

func (p *PostgreSQLBackend) resumeTime(ctx context.Context, startRV int64) (time.Time, bool) {
	if startRV <= 0 {
		return time.Time{}, false
	}
	var updatedAt sql.NullTime
	err := p.db.QueryRowContext(ctx,
		`SELECT updated_at FROM resources WHERE resource_version >= $1 ORDER BY resource_version ASC LIMIT 1`,
		startRV).Scan(&updatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return time.Time{}, false
	}
	if err != nil {
		klog.Errorf("resume time lookup failed, falling back to replay-all classification (startRV=%d): %v", startRV, err)
		return time.Time{}, false
	}
	if !updatedAt.Valid {
		klog.Warningf("resume time lookup found NULL updated_at, falling back to replay-all classification (startRV=%d)", startRV)
		return time.Time{}, false
	}
	return updatedAt.Time, true
}

func (p *PostgreSQLBackend) resumeReplayFloor(ctx context.Context, startRV int64) int64 {
	fallback := startRV - relistLookbackRVs
	if fallback < 0 {
		fallback = 0
	}
	if startRV <= 0 {
		return 0
	}
	var hasAnchor bool
	var floor sql.NullInt64
	err := p.db.QueryRowContext(ctx,
		`WITH anchor AS (
			SELECT updated_at FROM resources WHERE resource_version <= $1 ORDER BY resource_version DESC LIMIT 1
		)
		SELECT
			EXISTS (SELECT 1 FROM anchor),
			(SELECT r.resource_version FROM resources r, anchor a
				WHERE r.resource_version <= $1 AND r.updated_at < a.updated_at - $2::float8 * interval '1 second'
				ORDER BY r.resource_version DESC LIMIT 1)`,
		startRV, resumeReplayWindow.Seconds()).Scan(&hasAnchor, &floor)
	if err != nil || !hasAnchor {
		return fallback
	}
	return floor.Int64
}
