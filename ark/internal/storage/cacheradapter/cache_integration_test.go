//go:build integration
// +build integration

/* Copyright 2025. McKinsey & Company */

package cacheradapter_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"sort"
	"strconv"
	"testing"
	"time"

	_ "github.com/lib/pq"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/fields"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/serializer"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apiserver/pkg/storage"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
	arkstorage "mckinsey.com/ark/internal/storage"
	"mckinsey.com/ark/internal/storage/cacheradapter"
	"mckinsey.com/ark/internal/storage/postgresql"
)

const agentKind = "Agent"

type env struct {
	cfg     postgresql.Config
	backend *postgresql.PostgreSQLBackend
	db      *sql.DB
	store   *cacheradapter.CachedStore
	ns      string
}

func setup(t *testing.T) *env {
	t.Helper()
	host := os.Getenv("POSTGRES_HOST")
	if host == "" {
		t.Skip("POSTGRES_HOST not set, skipping integration test")
	}
	port := 5432
	if p := os.Getenv("POSTGRES_PORT"); p != "" {
		if parsed, err := strconv.Atoi(p); err == nil {
			port = parsed
		}
	}
	user := os.Getenv("POSTGRES_USER")
	if user == "" {
		user = "postgres"
	}
	database := os.Getenv("POSTGRES_DB")
	if database == "" {
		database = "ark"
	}
	cfg := postgresql.Config{
		Host: host, Port: port, Database: database, User: user,
		Password: os.Getenv("POSTGRES_PASSWORD"), SSLMode: "disable",
	}

	backend, err := postgresql.New(cfg, agentConverter{})
	if err != nil {
		t.Fatalf("create backend: %v", err)
	}
	t.Cleanup(func() { _ = backend.Close() })
	backend.StartWALConsumer()

	db, err := sql.Open("postgres", fmt.Sprintf(
		"host=%s port=%d user=%s password=%s dbname=%s sslmode=disable",
		cfg.Host, cfg.Port, cfg.User, cfg.Password, cfg.Database))
	if err != nil {
		t.Fatalf("open checker connection: %v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	ns := fmt.Sprintf("wc-it-%d", time.Now().UnixNano())
	t.Cleanup(func() {
		_, _ = db.Exec("DELETE FROM resources WHERE namespace = $1", ns)
	})

	scheme := runtime.NewScheme()
	if err := arkv1alpha1.AddToScheme(scheme); err != nil {
		t.Fatalf("add to scheme: %v", err)
	}
	adapter := cacheradapter.New(backend, agentKind, true,
		func() runtime.Object { return &arkv1alpha1.Agent{} },
		func() runtime.Object { return &arkv1alpha1.AgentList{} })
	store, err := cacheradapter.NewCachedStore(adapter, "agents",
		serializer.NewCodecFactory(scheme).LegacyCodec(arkv1alpha1.GroupVersion), 75*time.Second)
	if err != nil {
		t.Fatalf("new cached store: %v", err)
	}
	t.Cleanup(store.Stop)

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := store.Wait(ctx); err != nil {
		t.Fatalf("cache not ready: %v", err)
	}
	return &env{cfg: cfg, backend: backend, db: db, store: store, ns: ns}
}

func (e *env) agent(name string, lbls map[string]string) *arkv1alpha1.Agent {
	return &arkv1alpha1.Agent{
		TypeMeta:   metav1.TypeMeta{APIVersion: "ark.mckinsey.com/v1alpha1", Kind: agentKind},
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: e.ns, UID: types.UID("uid-" + name + "-" + e.ns), Labels: lbls},
	}
}

func (e *env) headRV(t *testing.T) string {
	t.Helper()
	_, _, rv, err := e.backend.List(context.Background(), agentKind, e.ns, listOpts())
	if err != nil {
		t.Fatalf("list head revision: %v", err)
	}
	return strconv.FormatInt(rv, 10)
}

func (e *env) cacheNames(t *testing.T, rv string, pred storage.SelectionPredicate) []string {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	list := &arkv1alpha1.AgentList{}
	if err := e.store.GetList(ctx, "/agents/"+e.ns, storage.ListOptions{
		ResourceVersion:      rv,
		ResourceVersionMatch: metav1.ResourceVersionMatchNotOlderThan,
		Recursive:            true,
		Predicate:            pred,
	}, list); err != nil {
		t.Fatalf("cache get list: %v", err)
	}
	var names []string
	for _, item := range list.Items {
		names = append(names, item.Name)
	}
	sort.Strings(names)
	return names
}

func (e *env) waitWALStreaming(t *testing.T) {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		var n int
		if err := e.db.QueryRow("SELECT count(*) FROM pg_stat_replication WHERE state = 'streaming'").Scan(&n); err == nil && n > 0 {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatal("the WAL consumer never started streaming")
}

func everything() storage.SelectionPredicate {
	return storage.SelectionPredicate{Label: labels.Everything(), Field: fields.Everything(), GetAttrs: cacheradapter.GetAttrs}
}

func TestWatchCache_ReadYourWriteAfterCreateUpdateDelete_Integration(t *testing.T) {
	e := setup(t)
	ctx := context.Background()

	if err := e.backend.Create(ctx, agentKind, e.ns, "a", e.agent("a", nil)); err != nil {
		t.Fatalf("create: %v", err)
	}
	if got := e.cacheNames(t, e.headRV(t), everything()); len(got) != 1 || got[0] != "a" {
		t.Fatalf("after create, expected [a], got %v", got)
	}

	current, err := e.backend.Get(ctx, agentKind, e.ns, "a")
	if err != nil {
		t.Fatalf("get: %v", err)
	}
	updated := current.(*arkv1alpha1.Agent)
	updated.Labels = map[string]string{"step": "updated"}
	if err := e.backend.Update(ctx, agentKind, e.ns, "a", updated); err != nil {
		t.Fatalf("update: %v", err)
	}
	pred := everything()
	pred.Label = labels.SelectorFromSet(labels.Set{"step": "updated"})
	if got := e.cacheNames(t, e.headRV(t), pred); len(got) != 1 || got[0] != "a" {
		t.Fatalf("after update, expected [a] with step=updated, got %v", got)
	}

	if err := e.backend.Delete(ctx, agentKind, e.ns, "a"); err != nil {
		t.Fatalf("delete: %v", err)
	}
	if got := e.cacheNames(t, e.headRV(t), everything()); len(got) != 0 {
		t.Fatalf("after delete, expected no items, got %v", got)
	}
}

func TestWatchCache_ResumesAfterWALReconnect_Integration(t *testing.T) {
	e := setup(t)
	ctx := context.Background()

	if err := e.backend.Create(ctx, agentKind, e.ns, "keep", e.agent("keep", nil)); err != nil {
		t.Fatalf("create keep: %v", err)
	}
	if err := e.backend.Create(ctx, agentKind, e.ns, "gone", e.agent("gone", nil)); err != nil {
		t.Fatalf("create gone: %v", err)
	}
	if got := e.cacheNames(t, e.headRV(t), everything()); len(got) != 2 {
		t.Fatalf("expected 2 items before the disconnect, got %v", got)
	}

	if _, err := e.db.Exec("SELECT pg_terminate_backend(pid) FROM pg_stat_replication"); err != nil {
		t.Fatalf("terminate walsender: %v", err)
	}

	if err := e.backend.Delete(ctx, agentKind, e.ns, "gone"); err != nil {
		t.Fatalf("delete gone: %v", err)
	}
	if err := e.backend.Create(ctx, agentKind, e.ns, "late", e.agent("late", nil)); err != nil {
		t.Fatalf("create late: %v", err)
	}

	got := e.cacheNames(t, e.headRV(t), everything())
	if len(got) != 2 || got[0] != "keep" || got[1] != "late" {
		t.Fatalf("after the WAL reconnect expected [keep late], got %v", got)
	}
}

func TestWatchCache_ListMatchesBackend_Integration(t *testing.T) {
	e := setup(t)
	ctx := context.Background()

	for name, lbls := range map[string]map[string]string{
		"red-1":  {"color": "red"},
		"red-2":  {"color": "red"},
		"blue-1": {"color": "blue"},
		"plain":  nil,
	} {
		if err := e.backend.Create(ctx, agentKind, e.ns, name, e.agent(name, lbls)); err != nil {
			t.Fatalf("create %s: %v", name, err)
		}
	}
	rv := e.headRV(t)

	cases := map[string]storage.SelectionPredicate{
		"everything": everything(),
		"label":      {Label: labels.SelectorFromSet(labels.Set{"color": "red"}), Field: fields.Everything(), GetAttrs: cacheradapter.GetAttrs},
		"field":      {Label: labels.Everything(), Field: fields.OneTermEqualSelector("metadata.name", "plain"), GetAttrs: cacheradapter.GetAttrs},
	}
	for name, pred := range cases {
		backendOpts := listOpts()
		backendOpts.LabelSelector = pred.Label.String()
		backendOpts.FieldSelector = pred.Field.String()
		objs, _, _, err := e.backend.List(ctx, agentKind, e.ns, backendOpts)
		if err != nil {
			t.Fatalf("%s: backend list: %v", name, err)
		}
		var want []string
		for _, o := range objs {
			want = append(want, o.(*arkv1alpha1.Agent).Name)
		}
		sort.Strings(want)

		got := e.cacheNames(t, rv, pred)
		if fmt.Sprint(got) != fmt.Sprint(want) {
			t.Errorf("%s: cache returned %v, backend returned %v", name, got, want)
		}
	}
}

func listOpts() arkstorage.ListOptions { return arkstorage.ListOptions{} }

type agentConverter struct{}

func (agentConverter) NewObject(string) runtime.Object     { return &arkv1alpha1.Agent{} }
func (agentConverter) NewListObject(string) runtime.Object { return &arkv1alpha1.AgentList{} }
func (agentConverter) Encode(obj runtime.Object) ([]byte, error) {
	return json.Marshal(obj)
}

func (agentConverter) Decode(_ string, data []byte) (runtime.Object, error) {
	agent := &arkv1alpha1.Agent{}
	if err := json.Unmarshal(data, agent); err != nil {
		return nil, err
	}
	return agent, nil
}
func (agentConverter) APIVersion(string) string { return "ark.mckinsey.com/v1alpha1" }

func TestWatchCache_UnsetRVListSeesWriteAfterOtherKindWrites_Integration(t *testing.T) {
	e := setup(t)
	ctx := context.Background()

	if err := e.backend.Create(ctx, agentKind, e.ns, "a", e.agent("a", nil)); err != nil {
		t.Fatalf("create agent: %v", err)
	}
	other := &arkv1alpha1.Model{
		TypeMeta:   metav1.TypeMeta{APIVersion: "ark.mckinsey.com/v1alpha1", Kind: "Model"},
		ObjectMeta: metav1.ObjectMeta{Name: "m", Namespace: e.ns, UID: types.UID("uid-m-" + e.ns)},
	}
	if err := e.backend.Create(ctx, "Model", e.ns, "m", other); err != nil {
		t.Fatalf("create model: %v", err)
	}

	start := time.Now()
	lctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	list := &arkv1alpha1.AgentList{}
	if err := e.store.GetList(lctx, "/agents/"+e.ns, storage.ListOptions{Recursive: true, Predicate: everything()}, list); err != nil {
		t.Fatalf("unset-RV list: %v", err)
	}
	if len(list.Items) != 1 || list.Items[0].Name != "a" {
		t.Fatalf("expected [a], got %+v", list.Items)
	}
	if elapsed := time.Since(start); elapsed > 3*time.Second {
		t.Fatalf("unset-RV list took %v, the cache is waiting for a version its kind never reaches", elapsed)
	}
}

func TestWatchCache_LateCommitEndsWatchAndRelistSeesRow_Integration(t *testing.T) {
	e := setup(t)
	ctx := context.Background()
	e.waitWALStreaming(t)

	tx, err := e.db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("begin: %v", err)
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, `INSERT INTO resources (kind, namespace, name, uid) VALUES ($1, $2, 'late', 'uid-late')`, agentKind, e.ns); err != nil {
		t.Fatalf("insert late: %v", err)
	}

	if err := e.backend.Create(ctx, agentKind, e.ns, "early", e.agent("early", nil)); err != nil {
		t.Fatalf("create early: %v", err)
	}
	rv := e.headRV(t)
	if got := e.cacheNames(t, rv, everything()); len(got) != 1 || got[0] != "early" {
		t.Fatalf("expected [early] before the late commit, got %v", got)
	}

	wctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	w, err := e.store.Watch(wctx, "/agents/"+e.ns, storage.ListOptions{
		ResourceVersion: rv, Recursive: true, Predicate: everything(),
	})
	if err != nil {
		t.Fatalf("watch: %v", err)
	}
	defer w.Stop()

	if err := tx.Commit(); err != nil {
		t.Fatalf("commit late: %v", err)
	}

	delivered := false
	for ended := false; !ended; {
		select {
		case ev, ok := <-w.ResultChan():
			if !ok {
				ended = true
				break
			}
			if a, isAgent := ev.Object.(*arkv1alpha1.Agent); isAgent && a.Name == "late" {
				delivered = true
				ended = true
			}
		case <-wctx.Done():
			t.Fatal("a row committed out of order neither reached the watch nor ended it")
		}
	}
	if delivered {
		return
	}

	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		lctx, lcancel := context.WithTimeout(ctx, 3*time.Second)
		list := &arkv1alpha1.AgentList{}
		err := e.store.GetList(lctx, "/agents/"+e.ns, storage.ListOptions{
			ResourceVersion: "0", Recursive: true, Predicate: everything(),
		}, list)
		lcancel()
		if err == nil {
			names := map[string]bool{}
			for _, item := range list.Items {
				names[item.Name] = true
			}
			if names["late"] && names["early"] {
				return
			}
		}
		time.Sleep(200 * time.Millisecond)
	}
	t.Fatal("after the watch ended, a relist from the cache never contained the late row")
}

func TestWatchCache_BackendBaselineOutOfOrder_Integration(t *testing.T) {
	e := setup(t)
	ctx := context.Background()
	e.waitWALStreaming(t)

	tx, err := e.db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatalf("begin: %v", err)
	}
	defer func() { _ = tx.Rollback() }()
	if _, err := tx.ExecContext(ctx, `INSERT INTO resources (kind, namespace, name, uid) VALUES ($1, $2, 'late', 'uid-late')`, agentKind, e.ns); err != nil {
		t.Fatalf("insert late: %v", err)
	}

	if err := e.backend.Create(ctx, agentKind, e.ns, "early", e.agent("early", nil)); err != nil {
		t.Fatalf("create early: %v", err)
	}
	rv := e.headRV(t)
	if got := e.cacheNames(t, rv, everything()); len(got) != 1 || got[0] != "early" {
		t.Fatalf("expected [early] before the late commit, got %v", got)
	}

	if err := tx.Commit(); err != nil {
		t.Fatalf("commit late: %v", err)
	}

	wctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	w, err := e.backend.Watch(wctx, agentKind, e.ns, arkstorage.WatchOptions{ResourceVersion: rv})
	if err != nil {
		t.Fatalf("watch: %v", err)
	}
	defer w.Stop()

	for {
		select {
		case ev, ok := <-w.ResultChan():
			if !ok {
				t.Fatal("watch closed before delivering the late row")
			}
			if a, isAgent := ev.Object.(*arkv1alpha1.Agent); isAgent && a.Name == "late" {
				return
			}
		case <-wctx.Done():
			t.Fatalf("watch from %s never delivered the row that committed after it", rv)
		}
	}
}
