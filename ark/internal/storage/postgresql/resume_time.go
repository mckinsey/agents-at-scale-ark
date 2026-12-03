/* Copyright 2025. McKinsey & Company */

package postgresql

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"k8s.io/klog/v2"
)

const resumeTimeSlack = time.Second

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
