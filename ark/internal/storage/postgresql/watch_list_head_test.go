/* Copyright 2025. McKinsey & Company */

package postgresql

import (
	"errors"
	"testing"

	"github.com/DATA-DOG/go-sqlmock"

	"mckinsey.com/ark/internal/storage"
)

const (
	maxRVQueryPattern      = `SELECT MAX\(resource_version\) FROM resources`
	purgeFloorQueryPattern = `SELECT value FROM storage_metadata WHERE key = 'watch_purge_floor'`
)

var relistColumns = []string{
	"resource_version", "generation", "namespace", "name", "uid", "spec", "status", "labels",
	"annotations", "finalizers", "owner_references", "created_at", "deleted_at", "deletion_timestamp",
}

func newUnsyncedWatcher(t *testing.T, opts storage.WatchOptions, requestedRV uint64) (*postgresWatcher, sqlmock.Sqlmock) {
	t.Helper()
	db, mock, err := sqlmock.New()
	if err != nil {
		t.Fatalf("sqlmock: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })
	w := newBookmarkWatcher(opts)
	w.backend.db = db
	w.initialSynced = false
	w.initialHeadRV = 0
	w.requestedRV = requestedRV
	return w, mock
}

func syncAndTakeBookmarkRV(t *testing.T, w *postgresWatcher) string {
	t.Helper()
	if err := w.relist(); err != nil {
		t.Fatalf("relist: %v", err)
	}
	w.initialSynced = true
	w.sendBookmark()
	ev, ok := takeEvent(t, w)
	if !ok {
		t.Fatal("no bookmark after the initial relist")
	}
	return bookmarkMeta(t, ev).GetResourceVersion()
}

func TestRelist_WatchListBookmarkUsesTheLiveHeadNotTheCachedOne(t *testing.T) {
	w, mock := newUnsyncedWatcher(t, storage.WatchOptions{SendInitialEvents: true, AllowWatchBookmarks: true}, 900)
	mock.ExpectQuery(maxRVQueryPattern).WillReturnRows(sqlmock.NewRows([]string{"max"}).AddRow(900))
	mock.ExpectQuery("SELECT resource_version").WillReturnRows(sqlmock.NewRows(relistColumns))

	if got := syncAndTakeBookmarkRV(t, w); got != "900" {
		t.Errorf("initial-events-end resourceVersion = %s, want the live head 900, not the cached 7", got)
	}
	if err := mock.ExpectationsWereMet(); err != nil {
		t.Errorf("unmet expectations: %v", err)
	}
}

func TestRelist_WatchListHeadIsLiftedToThePurgeFloor(t *testing.T) {
	w, mock := newUnsyncedWatcher(t, storage.WatchOptions{SendInitialEvents: true, AllowWatchBookmarks: true}, 0)
	w.backend.cachedPurgeFloor.Store(950)
	mock.ExpectQuery(maxRVQueryPattern).WillReturnRows(sqlmock.NewRows([]string{"max"}).AddRow(900))
	mock.ExpectQuery("SELECT resource_version").WillReturnRows(sqlmock.NewRows(relistColumns))

	if got := syncAndTakeBookmarkRV(t, w); got != "950" {
		t.Errorf("initial-events-end resourceVersion = %s, want the purge floor 950", got)
	}
	if err := mock.ExpectationsWereMet(); err != nil {
		t.Errorf("unmet expectations: %v", err)
	}
}

func TestRelist_WatchListHeadBelowTheRequestRereadsThePurgeFloor(t *testing.T) {
	w, mock := newUnsyncedWatcher(t, storage.WatchOptions{SendInitialEvents: true, AllowWatchBookmarks: true}, 1000)
	mock.ExpectQuery(maxRVQueryPattern).WillReturnRows(sqlmock.NewRows([]string{"max"}).AddRow(900))
	mock.ExpectQuery(purgeFloorQueryPattern).WillReturnRows(sqlmock.NewRows([]string{"value"}).AddRow(1000))
	mock.ExpectQuery("SELECT resource_version").WillReturnRows(sqlmock.NewRows(relistColumns))

	if got := syncAndTakeBookmarkRV(t, w); got != "1000" {
		t.Errorf("initial-events-end resourceVersion = %s, want the floor another replica raised to 1000", got)
	}
	if err := mock.ExpectationsWereMet(); err != nil {
		t.Errorf("unmet expectations: %v", err)
	}
}

func TestRelist_WatchListHeadBelowTheRequestIsNotClamped(t *testing.T) {
	w, mock := newUnsyncedWatcher(t, storage.WatchOptions{SendInitialEvents: true, AllowWatchBookmarks: true}, 1000)
	mock.ExpectQuery(maxRVQueryPattern).WillReturnRows(sqlmock.NewRows([]string{"max"}).AddRow(900))
	mock.ExpectQuery(purgeFloorQueryPattern).WillReturnRows(sqlmock.NewRows([]string{"value"}).AddRow(950))
	mock.ExpectQuery("SELECT resource_version").WillReturnRows(sqlmock.NewRows(relistColumns))

	if got := syncAndTakeBookmarkRV(t, w); got != "950" {
		t.Errorf("initial-events-end resourceVersion = %s, want the head 950; announcing the request 1000 would claim data the relist did not see", got)
	}
}

func TestRelist_SyncedWatchListDoesNotReadTheHeadAgain(t *testing.T) {
	w, mock := newUnsyncedWatcher(t, storage.WatchOptions{SendInitialEvents: true, AllowWatchBookmarks: true}, 0)
	w.initialSynced = true
	w.initialHeadRV = 900
	mock.ExpectQuery("SELECT resource_version").WillReturnRows(sqlmock.NewRows(relistColumns))

	if err := w.relist(); err != nil {
		t.Fatalf("relist: %v", err)
	}
	if w.initialHeadRV != 900 {
		t.Errorf("initialHeadRV = %d after a recovery relist, want the initial 900", w.initialHeadRV)
	}
	if err := mock.ExpectationsWereMet(); err != nil {
		t.Errorf("unmet expectations: %v", err)
	}
}

func TestRelist_WatchListHeadReadFailureFailsTheRelist(t *testing.T) {
	w, mock := newUnsyncedWatcher(t, storage.WatchOptions{SendInitialEvents: true, AllowWatchBookmarks: true}, 900)
	boom := errors.New("boom")
	mock.ExpectQuery(maxRVQueryPattern).WillReturnError(boom)

	if err := w.relist(); !errors.Is(err, boom) {
		t.Fatalf("relist error = %v, want the head read failure", err)
	}
	if w.initialHeadRV != 0 {
		t.Errorf("initialHeadRV = %d after a failed head read, want it unset", w.initialHeadRV)
	}
	w.sendBookmark()
	if ev, ok := takeEvent(t, w); ok {
		t.Errorf("bookmark sent after a failed initial relist: %+v", ev)
	}
	if err := mock.ExpectationsWereMet(); err != nil {
		t.Errorf("unmet expectations: %v", err)
	}
}

func TestRelist_OrdinaryWatchDoesNotReadTheHead(t *testing.T) {
	w, mock := newUnsyncedWatcher(t, storage.WatchOptions{AllowWatchBookmarks: true}, 0)
	mock.ExpectQuery("SELECT resource_version").WillReturnRows(sqlmock.NewRows(relistColumns))

	if err := w.relist(); err != nil {
		t.Fatalf("relist: %v", err)
	}
	if err := mock.ExpectationsWereMet(); err != nil {
		t.Errorf("unmet expectations: %v", err)
	}
}

func TestSendBookmark_PeriodicBookmarkNeverGoesBelowTheInitialEventsEnd(t *testing.T) {
	w := newBookmarkWatcher(storage.WatchOptions{SendInitialEvents: true, AllowWatchBookmarks: true})
	w.initialHeadRV = 900

	w.sendBookmark()
	w.sendBookmark()

	first, _ := takeEvent(t, w)
	second, ok := takeEvent(t, w)
	if !ok {
		t.Fatal("no periodic bookmark")
	}
	if got := bookmarkMeta(t, first).GetResourceVersion(); got != "900" {
		t.Errorf("initial-events-end resourceVersion = %s, want 900", got)
	}
	if got := bookmarkMeta(t, second).GetResourceVersion(); got != "900" {
		t.Errorf("periodic bookmark resourceVersion = %s, want 900, not the stale cached head 7", got)
	}
}
