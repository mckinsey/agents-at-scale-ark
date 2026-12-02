/* Copyright 2025. McKinsey & Company */

package postgresql

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/DATA-DOG/go-sqlmock"
	"github.com/lib/pq"
)

func TestStartWALConsumer_ConsumesOnce(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	p := &PostgreSQLBackend{ctx: ctx}

	p.StartWALConsumer()
	p.StartWALConsumer()

	ran := false
	p.walOnce.Do(func() { ran = true })
	if ran {
		t.Error("StartWALConsumer did not consume walOnce")
	}
}

func TestRunWALConsumer_RestartsAfterItsContextIsCancelled(t *testing.T) {
	backendCtx, backendCancel := context.WithCancel(context.Background())
	defer backendCancel()
	p := &PostgreSQLBackend{ctx: backendCtx, cancel: backendCancel, connStr: "host=127.0.0.1 port=1 user=ark connect_timeout=1"}

	for round := range 2 {
		runCtx, stop := context.WithCancel(context.Background())
		done := make(chan struct{})
		go func() {
			p.RunWALConsumer(runCtx)
			close(done)
		}()
		time.Sleep(50 * time.Millisecond)
		stop()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatalf("round %d: RunWALConsumer did not return after its context was cancelled", round)
		}
		if backendCtx.Err() != nil {
			t.Fatalf("round %d: cancelling the run context cancelled the backend context", round)
		}
	}
}

func TestAssertSchemaCompatible_CompatibleVersion(t *testing.T) {
	db, mock, err := sqlmock.New()
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()

	mock.ExpectQuery("SELECT version, dirty FROM ark_apiserver_schema_migrations").
		WillReturnRows(sqlmock.NewRows([]string{"version", "dirty"}).AddRow(schemaVersion, false))

	if err := assertSchemaCompatible(context.Background(), db); err != nil {
		t.Fatalf("assertSchemaCompatible: %v", err)
	}
	if err := mock.ExpectationsWereMet(); err != nil {
		t.Error(err)
	}
}

func TestAssertSchemaCompatible_Errors(t *testing.T) {
	cases := []struct {
		name      string
		expect    func(mock sqlmock.Sqlmock)
		wantUnmig bool
	}{
		{
			name: "missing version table",
			expect: func(mock sqlmock.Sqlmock) {
				mock.ExpectQuery("SELECT version, dirty FROM ark_apiserver_schema_migrations").
					WillReturnError(&pq.Error{Code: undefinedTableCode})
			},
			wantUnmig: true,
		},
		{
			name: "no rows recorded",
			expect: func(mock sqlmock.Sqlmock) {
				mock.ExpectQuery("SELECT version, dirty FROM ark_apiserver_schema_migrations").
					WillReturnRows(sqlmock.NewRows([]string{"version", "dirty"}))
			},
			wantUnmig: true,
		},
		{
			name: "dirty schema",
			expect: func(mock sqlmock.Sqlmock) {
				mock.ExpectQuery("SELECT version, dirty FROM ark_apiserver_schema_migrations").
					WillReturnRows(sqlmock.NewRows([]string{"version", "dirty"}).AddRow(schemaVersion, true))
			},
		},
		{
			name: "database behind this build",
			expect: func(mock sqlmock.Sqlmock) {
				mock.ExpectQuery("SELECT version, dirty FROM ark_apiserver_schema_migrations").
					WillReturnRows(sqlmock.NewRows([]string{"version", "dirty"}).AddRow(schemaVersion-1, false))
			},
		},
	}

	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			db, mock, err := sqlmock.New()
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = db.Close() }()
			c.expect(mock)

			err = assertSchemaCompatible(context.Background(), db)
			if err == nil {
				t.Fatal("expected error")
			}
			if c.wantUnmig && !errors.Is(err, ErrSchemaUnmigrated) {
				t.Errorf("expected ErrSchemaUnmigrated, got %v", err)
			}
			if err := mock.ExpectationsWereMet(); err != nil {
				t.Error(err)
			}
		})
	}
}
