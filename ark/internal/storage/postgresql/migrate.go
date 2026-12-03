/* Copyright 2025. McKinsey & Company */

package postgresql

import (
	"context"
	"database/sql"
	"embed"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/lib/pq"
	"k8s.io/klog/v2"
)

// migrationsFS embeds the migration files so the runtime can derive the schema
// version it depends on directly from them. The migrate image
// (Dockerfile.migrate) copies the same directory, so the runtime and the
// migration step share one source of truth and the version cannot drift.
//
//go:embed migrations/*.sql
var migrationsFS embed.FS

// schemaVersion is the highest migration this build ships, derived from the
// embedded migration files. This build requires every column those migrations
// add, so it is both the version the runtime expects and the lowest version it
// can run against.
var schemaVersion = mustLatestMigrationVersion()

const (
	// schemaMigrationsTable is the golang-migrate version-tracking table for the
	// apiserver. It is deliberately NOT the default "schema_migrations": the
	// ark-broker runs its own golang-migrate against the same database, and a
	// shared default table makes the two migration histories collide - each tool
	// reads the other's version and skips its own low-numbered migrations. The
	// migrate Job passes the matching x-migrations-table in its -database URL.
	schemaMigrationsTable = "ark_apiserver_schema_migrations"

	// undefinedTableCode is the PostgreSQL error code for a missing relation.
	undefinedTableCode = "42P01"
)

// ErrSchemaUnmigrated is returned when the database has no recorded schema
// version. The runtime never creates the schema itself; migrations must be
// applied by the separate migration step (the ark-controller-migrate image)
// first.
var ErrSchemaUnmigrated = errors.New("database schema is not migrated")

// mustLatestMigrationVersion returns the highest version number among the
// embedded *.up.sql files (e.g. 000002_api_version.up.sql -> 2). It panics on a
// missing or malformed set, which can only result from a broken build.
func mustLatestMigrationVersion() int64 {
	entries, err := migrationsFS.ReadDir("migrations")
	if err != nil {
		panic(fmt.Sprintf("read embedded migrations: %v", err))
	}
	var latest int64
	for _, e := range entries {
		name := e.Name()
		if !strings.HasSuffix(name, ".up.sql") {
			continue
		}
		prefix, _, ok := strings.Cut(name, "_")
		if !ok {
			panic(fmt.Sprintf("migration file %q is missing a version prefix", name))
		}
		v, err := strconv.ParseInt(prefix, 10, 64)
		if err != nil {
			panic(fmt.Sprintf("migration file %q has a non-numeric version prefix: %v", name, err))
		}
		if v > latest {
			latest = v
		}
	}
	if latest == 0 {
		panic("no embedded *.up.sql migrations found")
	}
	return latest
}

// assertSchemaCompatible verifies the database schema version is usable by this
// binary, failing fast otherwise. It executes no DDL and reads the version
// golang-migrate records in the schemaMigrationsTable.
//
// This build requires every migration it ships, so a database behind
// schemaVersion is rejected: the runtime writes columns those migrations add and
// would otherwise fail on every write. A database ahead of schemaVersion is
// tolerated so an old runtime pod keeps serving while a rolling upgrade advances
// the schema; such a pod predates the newer columns and never touches them.
func assertSchemaCompatible(ctx context.Context, db *sql.DB) error {
	var (
		version int64
		dirty   bool
	)
	err := db.QueryRowContext(ctx, "SELECT version, dirty FROM "+schemaMigrationsTable+" LIMIT 1").Scan(&version, &dirty)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("%w: no migrations recorded; run the migration step before starting the runtime", ErrSchemaUnmigrated)
		}
		var pqErr *pq.Error
		if errors.As(err, &pqErr) && string(pqErr.Code) == undefinedTableCode {
			return fmt.Errorf("%w: no %s table found; run the migration step before starting the runtime", ErrSchemaUnmigrated, schemaMigrationsTable)
		}
		return fmt.Errorf("read schema version: %w", err)
	}
	if dirty {
		return fmt.Errorf("database schema version %d is marked dirty; a previous migration failed and must be resolved before starting the runtime", version)
	}
	if version < schemaVersion {
		return fmt.Errorf("database schema version %d is older than version %d required by this build; apply migrations before starting the runtime",
			version, schemaVersion)
	}
	if version > schemaVersion {
		klog.Infof("database schema version %d is ahead of this build's version %d; continuing (rolling upgrade in progress)", version, schemaVersion)
	}
	klog.Infof("database schema version %d is compatible with this build (version %d)", version, schemaVersion)
	return nil
}
