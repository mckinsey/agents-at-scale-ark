/* Copyright 2025. McKinsey & Company */

package apiserver

import (
	"context"
	"strings"
	"testing"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	genericrequest "k8s.io/apiserver/pkg/endpoints/request"
	"k8s.io/apiserver/pkg/registry/rest"
	"k8s.io/apiserver/pkg/warning"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
	"mckinsey.com/ark/internal/apiserver/registry"
	"mckinsey.com/ark/internal/storage"
	"mckinsey.com/ark/internal/validation"
)

const (
	mcpFinalizer  = "ark.mckinsey.com/finalizer"
	transportHTTP = "http"
)

type warningRecorder struct{ warnings []string }

func (r *warningRecorder) AddWarning(_, text string) { r.warnings = append(r.warnings, text) }

func newSchemaAdmissionStorage(backend storage.Backend, kind, resource string, newFunc, newListFunc func() runtime.Object) *AdmissionStorage {
	cfg := registry.ResourceConfig{
		Kind: kind, Resource: resource, SingularName: strings.ToLower(kind),
		NewFunc: newFunc, NewListFunc: newListFunc,
	}
	inner := registry.NewGenericStorage(backend, NewRegistryTypeConverter(), cfg, GetPrinterColumnRegistry())
	return NewAdmissionStorage(inner, validation.NewValidator(&nopLookup{}), nil, mustCRDSchema(kind))
}

func newMCPServerAdmissionStorage(backend storage.Backend) *AdmissionStorage {
	return newSchemaAdmissionStorage(backend, "MCPServer", "mcpservers",
		func() runtime.Object { return &arkv1alpha1.MCPServer{} },
		func() runtime.Object { return &arkv1alpha1.MCPServerList{} })
}

func contextForResource(resource string) context.Context {
	return genericrequest.WithRequestInfo(context.Background(), &genericrequest.RequestInfo{
		Namespace: nsTeamA,
		Resource:  resource,
		APIGroup:  arkv1alpha1.GroupVersion.Group,
	})
}

func mcpServer(name, transport string) *arkv1alpha1.MCPServer {
	return &arkv1alpha1.MCPServer{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: nsTeamA},
		Spec: arkv1alpha1.MCPServerSpec{
			Address:   arkv1alpha1.ValueSource{Value: "http://mcp.example:8080/mcp"},
			Transport: transport,
		},
	}
}

func seedMCPServer(t *testing.T, backend *fakeBackend, obj *arkv1alpha1.MCPServer) {
	t.Helper()
	obj.ResourceVersion = "1"
	if err := backend.Create(context.Background(), "MCPServer", obj.Namespace, obj.Name, obj); err != nil {
		t.Fatalf("seed: %v", err)
	}
}

func assertInvalidAt(t *testing.T, err error, path string) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected a schema rejection at %s, got none", path)
	}
	if !apierrors.IsInvalid(err) {
		t.Fatalf("want 422 Invalid like kube-apiserver, got %v", err)
	}
	if !strings.Contains(err.Error(), path) {
		t.Fatalf("error does not name %s: %v", path, err)
	}
}

func TestAdmissionStorage_Create_MCPServerTransportSchema(t *testing.T) {
	t.Parallel()

	for _, transport := range []string{"SSE", "websocket", "Http"} {
		t.Run("rejects "+transport, func(t *testing.T) {
			t.Parallel()
			s := newMCPServerAdmissionStorage(newFakeBackend())
			_, err := s.Create(contextForResource("mcpservers"), mcpServer("m", transport), nil, &metav1.CreateOptions{})
			assertInvalidAt(t, err, "spec.transport")
			if !strings.Contains(err.Error(), `MCPServer.ark.mckinsey.com "m" is invalid`) {
				t.Errorf("want the error to name the object, got %v", err)
			}
			if !strings.Contains(err.Error(), `Unsupported value: "`+transport+`"`) {
				t.Errorf("want the upstream enum message, got %v", err)
			}
		})
	}

	for name, transport := range map[string]string{"missing": "", transportHTTP: transportHTTP} {
		t.Run("stores "+name+" as http", func(t *testing.T) {
			t.Parallel()
			s := newMCPServerAdmissionStorage(newFakeBackend())
			out, err := s.Create(contextForResource("mcpservers"), mcpServer("m", transport), nil, &metav1.CreateOptions{})
			if err != nil {
				t.Fatalf("create: %v", err)
			}
			if got := out.(*arkv1alpha1.MCPServer).Spec.Transport; got != transportHTTP {
				t.Errorf("transport = %q, want the schema default http", got)
			}
		})
	}

	t.Run("accepts sse with the deprecation warning", func(t *testing.T) {
		t.Parallel()
		rec := &warningRecorder{}
		ctx := warning.WithWarningRecorder(contextForResource("mcpservers"), rec)
		s := newMCPServerAdmissionStorage(newFakeBackend())
		if _, err := s.Create(ctx, mcpServer("m", "sse"), nil, &metav1.CreateOptions{}); err != nil {
			t.Fatalf("create: %v", err)
		}
		if len(rec.warnings) != 1 || !strings.Contains(rec.warnings[0], "deprecated") {
			t.Errorf("warnings = %v, want the sse deprecation warning", rec.warnings)
		}
	})
}

func TestAdmissionStorage_Create_SchemaRejectionStoresNothing(t *testing.T) {
	t.Parallel()

	for name, opts := range map[string]*metav1.CreateOptions{
		"write":   {},
		"dry-run": {DryRun: []string{metav1.DryRunAll}},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			backend := newFakeBackend()
			s := newMCPServerAdmissionStorage(backend)
			called := 0
			createValidation := rest.ValidateObjectFunc(func(context.Context, runtime.Object) error {
				called++
				return nil
			})
			_, err := s.Create(contextForResource("mcpservers"), mcpServer("m", "SSE"), createValidation, opts)
			assertInvalidAt(t, err, "spec.transport")
			if len(backend.objects) != 0 {
				t.Errorf("rejected object reached storage: %v", backend.objects)
			}
			if called != 0 {
				t.Errorf("generic admission ran %d times after the schema rejected", called)
			}
		})
	}
}

func TestAdmissionStorage_Create_TeamEnumsEnforced(t *testing.T) {
	t.Parallel()

	newTeamStorage := func() *AdmissionStorage {
		return newSchemaAdmissionStorage(newFakeBackend(), "Team", "teams",
			func() runtime.Object { return &arkv1alpha1.Team{} },
			func() runtime.Object { return &arkv1alpha1.TeamList{} })
	}
	team := func(strategy, memberType string) *arkv1alpha1.Team {
		return &arkv1alpha1.Team{
			ObjectMeta: metav1.ObjectMeta{Name: "t"},
			Spec: arkv1alpha1.TeamSpec{
				Strategy: strategy,
				Members:  []arkv1alpha1.TeamMember{{Name: "a", Type: memberType}},
			},
		}
	}

	_, err := newTeamStorage().Create(contextForResource("teams"), team("parallel", "agent"), nil, &metav1.CreateOptions{})
	assertInvalidAt(t, err, "spec.strategy")

	_, err = newTeamStorage().Create(contextForResource("teams"), team("sequential", "robot"), nil, &metav1.CreateOptions{})
	assertInvalidAt(t, err, "spec.members[0].type")
}

func TestAdmissionStorage_Create_AppliesSchemaDefaults(t *testing.T) {
	t.Parallel()

	t.Run("tool http method", func(t *testing.T) {
		t.Parallel()
		s := newSchemaAdmissionStorage(newFakeBackend(), "Tool", "tools",
			func() runtime.Object { return &arkv1alpha1.Tool{} },
			func() runtime.Object { return &arkv1alpha1.ToolList{} })
		tool := &arkv1alpha1.Tool{
			ObjectMeta: metav1.ObjectMeta{Name: "t"},
			Spec: arkv1alpha1.ToolSpec{
				Type: "http",
				HTTP: &arkv1alpha1.HTTPSpec{URL: "https://api.example/v1"},
			},
		}
		out, err := s.Create(contextForResource("tools"), tool, nil, &metav1.CreateOptions{})
		if err != nil {
			t.Fatalf("create: %v", err)
		}
		if got := out.(*arkv1alpha1.Tool).Spec.HTTP.Method; got != "GET" {
			t.Errorf("method = %q, want the schema default GET", got)
		}
	})

	t.Run("query type", func(t *testing.T) {
		t.Parallel()
		backend := newFakeBackend()
		s := newQueryAdmissionStorage(backend, &validation.StorageLookup{Backend: backend})
		out, err := s.Create(contextForNamespace(nsTeamA), query("q"), nil, &metav1.CreateOptions{})
		if err != nil {
			t.Fatalf("create: %v", err)
		}
		if got := out.(*arkv1alpha1.Query).Spec.Type; got != "user" {
			t.Errorf("type = %q, want the schema default user", got)
		}
	})
}

func TestAdmissionStorage_Create_SchemaValidatesAfterArkMigration(t *testing.T) {
	t.Parallel()

	s := newSchemaAdmissionStorage(newFakeBackend(), "Model", "models",
		func() runtime.Object { return &arkv1alpha1.Model{} },
		func() runtime.Object { return &arkv1alpha1.ModelList{} })
	model := &arkv1alpha1.Model{
		ObjectMeta: metav1.ObjectMeta{Name: "legacy"},
		Spec: arkv1alpha1.ModelSpec{
			Type:  "openai",
			Model: arkv1alpha1.ValueSource{Value: "gpt-4o"},
			Config: arkv1alpha1.ModelConfig{OpenAI: &arkv1alpha1.OpenAIModelConfig{
				BaseURL: arkv1alpha1.ValueSource{Value: "https://api.openai.com/v1"},
				APIKey:  arkv1alpha1.ValueSource{Value: "sk-test"},
			}},
		},
	}
	out, err := s.Create(contextForResource("models"), model, nil, &metav1.CreateOptions{})
	if err != nil {
		t.Fatalf("a legacy Model migrated by Ark defaulting must pass the schema, got %v", err)
	}
	stored := out.(*arkv1alpha1.Model)
	if stored.Spec.Provider != "openai" || stored.Spec.Type != "completions" {
		t.Errorf("provider=%q type=%q, want the migration to openai/completions", stored.Spec.Provider, stored.Spec.Type)
	}
}

func TestAdmissionStorage_Update_RatchetsUnchangedInvalidFields(t *testing.T) {
	t.Parallel()

	stored := func() *arkv1alpha1.MCPServer {
		m := mcpServer("legacy", "SSE")
		m.Finalizers = []string{mcpFinalizer}
		return m
	}

	t.Run("finalizer removal passes", func(t *testing.T) {
		t.Parallel()
		backend := newFakeBackend()
		seedMCPServer(t, backend, stored())
		next := stored()
		next.ResourceVersion = "1"
		next.Finalizers = nil
		out, _, err := newMCPServerAdmissionStorage(backend).Update(contextForResource("mcpservers"), "legacy", rest.DefaultUpdatedObjectInfo(next), nil, nil, false, &metav1.UpdateOptions{})
		if err != nil {
			t.Fatalf("an object stored before the schema was enforced must still release its finalizer: %v", err)
		}
		if got := out.(*arkv1alpha1.MCPServer); len(got.Finalizers) != 0 || got.Spec.Transport != "SSE" {
			t.Errorf("finalizers=%v transport=%q, want none and the unchanged SSE", got.Finalizers, got.Spec.Transport)
		}
	})

	t.Run("changing the invalid field to another invalid value fails", func(t *testing.T) {
		t.Parallel()
		backend := newFakeBackend()
		seedMCPServer(t, backend, stored())
		next := stored()
		next.ResourceVersion = "1"
		next.Spec.Transport = "websocket"
		_, _, err := newMCPServerAdmissionStorage(backend).Update(contextForResource("mcpservers"), "legacy", rest.DefaultUpdatedObjectInfo(next), nil, nil, false, &metav1.UpdateOptions{})
		assertInvalidAt(t, err, "spec.transport")
	})

	t.Run("a new invalid field fails without reporting the ratcheted one", func(t *testing.T) {
		t.Parallel()
		backend := newFakeBackend()
		seedMCPServer(t, backend, stored())
		next := stored()
		next.ResourceVersion = "1"
		next.Spec.Headers = []arkv1alpha1.Header{{Name: "", Value: arkv1alpha1.HeaderValue{Value: "v"}}}
		_, _, err := newMCPServerAdmissionStorage(backend).Update(contextForResource("mcpservers"), "legacy", rest.DefaultUpdatedObjectInfo(next), nil, nil, false, &metav1.UpdateOptions{})
		assertInvalidAt(t, err, "spec.headers[0].name")
		if strings.Contains(err.Error(), "spec.transport") {
			t.Errorf("unchanged transport must be ratcheted, got %v", err)
		}
	})

	t.Run("a missing transport is defaulted on the next write", func(t *testing.T) {
		t.Parallel()
		backend := newFakeBackend()
		seedMCPServer(t, backend, mcpServer("legacy", ""))
		next := mcpServer("legacy", "")
		next.ResourceVersion = "1"
		next.Spec.Description = "touched"
		out, _, err := newMCPServerAdmissionStorage(backend).Update(contextForResource("mcpservers"), "legacy", rest.DefaultUpdatedObjectInfo(next), nil, nil, false, &metav1.UpdateOptions{})
		if err != nil {
			t.Fatalf("update: %v", err)
		}
		if got := out.(*arkv1alpha1.MCPServer).Spec.Transport; got != transportHTTP {
			t.Errorf("transport = %q, want the schema default http", got)
		}
	})
}

func TestAdmissionStorage_Update_UpsertEnforcesSchema(t *testing.T) {
	t.Parallel()

	s := newMCPServerAdmissionStorage(newFakeBackend())
	_, _, err := s.Update(contextForResource("mcpservers"), "m", rest.DefaultUpdatedObjectInfo(mcpServer("m", "SSE")), nil, nil, true, &metav1.UpdateOptions{})
	assertInvalidAt(t, err, "spec.transport")
}

func mcpServerWithEmptyClientAuthentication() *arkv1alpha1.MCPServer {
	m := mcpServer("m", transportHTTP)
	m.Spec.Authorization = &arkv1alpha1.MCPServerAuthorizationSpec{
		TokenSecretRef:    arkv1alpha1.TokenSecretReference{Name: "tokens"},
		ClientCredentials: &arkv1alpha1.ClientCredentialsSpec{ClientID: "ark"},
	}
	return m
}

func TestCRDSchema_CELRuleEnforcedAndRatcheted(t *testing.T) {
	t.Parallel()

	s := mustCRDSchema("MCPServer")
	ctx := context.Background()
	celMessage := "exactly one client authentication method must be set"

	err := s.validateCreate(ctx, mcpServerWithEmptyClientAuthentication())
	assertInvalidAt(t, err, "spec.authorization.clientCredentials.clientAuthentication")
	if !strings.Contains(err.Error(), celMessage) {
		t.Fatalf("want the CEL rule message, got %v", err)
	}

	old := mcpServerWithEmptyClientAuthentication()
	next := mcpServerWithEmptyClientAuthentication()
	next.Finalizers = []string{mcpFinalizer}
	if err := s.validateUpdate(ctx, next, old); err != nil {
		t.Errorf("an unchanged CEL violation must be ratcheted, got %v", err)
	}
}

func TestCRDSchema_CELSkippedWhenObjectIsStructurallyInvalid(t *testing.T) {
	t.Parallel()

	m := mcpServerWithEmptyClientAuthentication()
	m.Spec.Transport = "SSE"
	err := mustCRDSchema("MCPServer").validateCreate(context.Background(), m)
	assertInvalidAt(t, err, "spec.transport")
	if !strings.Contains(err.Error(), "some validation rules were not checked") {
		t.Errorf("want the upstream notice that CEL rules were skipped, got %v", err)
	}
}

func queryStatusStorage(t *testing.T, backend *fakeBackend) rest.Updater {
	t.Helper()
	return statusStorageFor(t, backend, "queries")
}

func statusStorageFor(t *testing.T, backend *fakeBackend, resource string) rest.Updater {
	t.Helper()
	schemas, err := embeddedCRDSchemas()
	if err != nil {
		t.Fatal(err)
	}
	resourceSchemas, err := schemas.forResources(arkv1alpha1.GroupVersion.Group, V1Alpha1Resources)
	if err != nil {
		t.Fatal(err)
	}
	lookup := &validation.StorageLookup{Backend: backend}
	got := resourceStorage(backend, NewRegistryTypeConverter(), V1Alpha1Resources, resourceSchemas, validation.NewValidator(lookup), lookup)
	return got[resource+"/status"].(rest.Updater)
}

func seedQueryWithPhase(t *testing.T, backend *fakeBackend, phase string) *arkv1alpha1.Query {
	t.Helper()
	q := query("q")
	q.Namespace = nsTeamA
	q.ResourceVersion = "1"
	q.Status.Phase = phase
	if err := backend.Create(context.Background(), "Query", nsTeamA, "q", q); err != nil {
		t.Fatalf("seed: %v", err)
	}
	return q.DeepCopy()
}

func TestStatusStorage_ValidatesStatusAgainstCRDSchema(t *testing.T) {
	t.Parallel()

	t.Run("rejects an out-of-enum phase", func(t *testing.T) {
		t.Parallel()
		backend := newFakeBackend()
		next := seedQueryWithPhase(t, backend, "running")
		next.Status.Phase = "bogus"
		_, _, err := queryStatusStorage(t, backend).Update(contextForResource("queries"), "q", rest.DefaultUpdatedObjectInfo(next), nil, nil, false, &metav1.UpdateOptions{})
		assertInvalidAt(t, err, "status.phase")
	})

	t.Run("accepts a valid phase", func(t *testing.T) {
		t.Parallel()
		backend := newFakeBackend()
		next := seedQueryWithPhase(t, backend, "running")
		next.Status.Phase = "done"
		if _, _, err := queryStatusStorage(t, backend).Update(contextForResource("queries"), "q", rest.DefaultUpdatedObjectInfo(next), nil, nil, false, &metav1.UpdateOptions{}); err != nil {
			t.Fatalf("update status: %v", err)
		}
	})

	t.Run("ratchets an unchanged invalid phase", func(t *testing.T) {
		t.Parallel()
		backend := newFakeBackend()
		next := seedQueryWithPhase(t, backend, "bogus")
		next.Status.ConversationId = "c1"
		if _, _, err := queryStatusStorage(t, backend).Update(contextForResource("queries"), "q", rest.DefaultUpdatedObjectInfo(next), nil, nil, false, &metav1.UpdateOptions{}); err != nil {
			t.Fatalf("a status stored before the schema was enforced must still accept unrelated writes: %v", err)
		}
	})
}

func newModelAdmissionStorage(backend storage.Backend) *AdmissionStorage {
	return newSchemaAdmissionStorage(backend, "Model", "models",
		func() runtime.Object { return &arkv1alpha1.Model{} },
		func() runtime.Object { return &arkv1alpha1.ModelList{} })
}

func legacyModel(name string) *arkv1alpha1.Model {
	return &arkv1alpha1.Model{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: nsTeamA},
		Spec: arkv1alpha1.ModelSpec{
			Type:  "openai",
			Model: arkv1alpha1.ValueSource{Value: "gpt-4o"},
			Config: arkv1alpha1.ModelConfig{OpenAI: &arkv1alpha1.OpenAIModelConfig{
				BaseURL: arkv1alpha1.ValueSource{Value: "https://api.openai.com/v1"},
				APIKey:  arkv1alpha1.ValueSource{Value: "sk-test"},
			}},
		},
	}
}

func assertMigratedModel(t *testing.T, out runtime.Object) {
	t.Helper()
	m := out.(*arkv1alpha1.Model)
	if m.Spec.Provider != "openai" || m.Spec.Type != "completions" {
		t.Errorf("provider=%q type=%q, want the migration to openai/completions", m.Spec.Provider, m.Spec.Type)
	}
}

func TestAdmissionStorage_Update_UpsertAppliesDefaultsAndMigration(t *testing.T) {
	t.Parallel()

	t.Run("schema default", func(t *testing.T) {
		t.Parallel()
		s := newMCPServerAdmissionStorage(newFakeBackend())
		out, _, err := s.Update(contextForResource("mcpservers"), "m", rest.DefaultUpdatedObjectInfo(mcpServer("m", "")), nil, nil, true, &metav1.UpdateOptions{})
		if err != nil {
			t.Fatalf("upsert: %v", err)
		}
		if got := out.(*arkv1alpha1.MCPServer).Spec.Transport; got != transportHTTP {
			t.Errorf("transport = %q, want the schema default http", got)
		}
	})

	t.Run("legacy model migrated before validation", func(t *testing.T) {
		t.Parallel()
		s := newModelAdmissionStorage(newFakeBackend())
		out, _, err := s.Update(contextForResource("models"), "legacy", rest.DefaultUpdatedObjectInfo(legacyModel("legacy")), nil, nil, true, &metav1.UpdateOptions{})
		if err != nil {
			t.Fatalf("upsert: %v", err)
		}
		assertMigratedModel(t, out)
	})
}

func TestAdmissionStorage_Update_SchemaValidatesAfterArkMigration(t *testing.T) {
	t.Parallel()

	backend := newFakeBackend()
	s := newModelAdmissionStorage(backend)
	ctx := contextForResource("models")
	created, err := s.Create(ctx, legacyModel("m"), nil, &metav1.CreateOptions{})
	if err != nil {
		t.Fatalf("seed: %v", err)
	}
	next := legacyModel("m")
	next.ResourceVersion = created.(*arkv1alpha1.Model).ResourceVersion
	out, _, err := s.Update(ctx, "m", rest.DefaultUpdatedObjectInfo(next), nil, nil, false, &metav1.UpdateOptions{})
	if err != nil {
		t.Fatalf("an update back to the legacy shape must be migrated before the schema check, got %v", err)
	}
	assertMigratedModel(t, out)
}

func TestAdmissionStorage_Create_DoesNotDefaultStatus(t *testing.T) {
	t.Parallel()

	backend := newFakeBackend()
	s := newQueryAdmissionStorage(backend, &validation.StorageLookup{Backend: backend})
	out, err := s.Create(contextForNamespace(nsTeamA), query("q"), nil, &metav1.CreateOptions{})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if got := out.(*arkv1alpha1.Query).Status.Phase; got != "" {
		t.Errorf("status.phase = %q, want it left to the controller as on etcd", got)
	}
}

func TestAdmissionStorage_Create_DefaultsInsideArrayItems(t *testing.T) {
	t.Parallel()

	s := newAgentAdmissionStorage(newFakeBackend())
	a := agent("a")
	a.Spec.Tools = []arkv1alpha1.AgentTool{{Type: "built-in", Name: "noop", Approval: &arkv1alpha1.ToolApprovalConfig{}}}
	out, err := s.Create(contextForNamespace(nsTeamA), a, nil, &metav1.CreateOptions{})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if got := out.(*arkv1alpha1.Agent).Spec.Tools[0].Approval.OnTimeout; got != "reject" {
		t.Errorf("tools[0].approval.onTimeout = %q, want the schema default reject", got)
	}
}

func TestAdmissionStorage_Create_NullListIsMissing(t *testing.T) {
	t.Parallel()

	s := newSchemaAdmissionStorage(newFakeBackend(), "Team", "teams",
		func() runtime.Object { return &arkv1alpha1.Team{} },
		func() runtime.Object { return &arkv1alpha1.TeamList{} })
	team := &arkv1alpha1.Team{ObjectMeta: metav1.ObjectMeta{Name: "t"}, Spec: arkv1alpha1.TeamSpec{Strategy: "sequential"}}
	_, err := s.Create(contextForResource("teams"), team, nil, &metav1.CreateOptions{})
	assertInvalidAt(t, err, "spec.members")
	if !strings.Contains(err.Error(), "Required value") {
		t.Errorf("a nil list serialized as null must be pruned and reported as missing, got %v", err)
	}
}

func TestStatusStorage_DefaultsStatusOnStatusWrites(t *testing.T) {
	t.Parallel()

	backend := newFakeBackend()
	next := seedQueryWithPhase(t, backend, "")
	next.Status.ConversationId = "c1"
	out, _, err := queryStatusStorage(t, backend).Update(contextForResource("queries"), "q", rest.DefaultUpdatedObjectInfo(next), nil, nil, false, &metav1.UpdateOptions{})
	if err != nil {
		t.Fatalf("update status: %v", err)
	}
	if got := out.(*arkv1alpha1.Query).Status.Phase; got != "pending" {
		t.Errorf("status.phase = %q, want the status schema default pending", got)
	}
}

func TestStatusStorage_RatchetsCELOnStoredSpec(t *testing.T) {
	t.Parallel()

	backend := newFakeBackend()
	stored := mcpServerWithEmptyClientAuthentication()
	seedMCPServer(t, backend, stored)
	next := stored.DeepCopy()
	next.Status.Conditions = []metav1.Condition{{Type: "Ready", Status: metav1.ConditionTrue, Reason: "Ok", LastTransitionTime: metav1.Now()}}
	if _, _, err := statusStorageFor(t, backend, "mcpservers").Update(contextForResource("mcpservers"), "m", rest.DefaultUpdatedObjectInfo(next), nil, nil, false, &metav1.UpdateOptions{}); err != nil {
		t.Fatalf("a status write must not fail on a CEL violation already stored in the spec: %v", err)
	}
}

func TestServedResourceSchemas_FailsWhenAKindHasNoSchema(t *testing.T) {
	t.Parallel()

	schemas, err := embeddedCRDSchemas()
	if err != nil {
		t.Fatal(err)
	}
	partial := crdSchemas{}
	for gvk, s := range schemas {
		if gvk.Kind != "Memory" {
			partial[gvk] = s
		}
	}
	if _, err := servedResourceSchemas(partial); err == nil || !strings.Contains(err.Error(), "Memory") {
		t.Fatalf("want startup to fail naming the kind without a schema, got %v", err)
	}
	if _, err := servedResourceSchemas(schemas); err != nil {
		t.Fatalf("embedded schemas must cover every served kind: %v", err)
	}
}
