/* Copyright 2025. McKinsey & Company */

package apiserver

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/watch"
	genericrequest "k8s.io/apiserver/pkg/endpoints/request"
	"k8s.io/apiserver/pkg/registry/rest"
	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
	"mckinsey.com/ark/internal/apiserver/registry"
	"mckinsey.com/ark/internal/storage"
	"mckinsey.com/ark/internal/validation"
)

// --- test doubles ------------------------------------------------------------

type fakeBackend struct {
	objects map[string]runtime.Object
}

func newFakeBackend() *fakeBackend {
	return &fakeBackend{objects: make(map[string]runtime.Object)}
}

func (f *fakeBackend) key(kind, ns, name string) string { return kind + "/" + ns + "/" + name }

func (f *fakeBackend) Create(_ context.Context, kind, ns, name string, obj runtime.Object) error {
	k := f.key(kind, ns, name)
	if _, ok := f.objects[k]; ok {
		return storage.ErrAlreadyExists
	}
	f.objects[k] = obj.DeepCopyObject()
	return nil
}

func (f *fakeBackend) Get(_ context.Context, kind, ns, name string) (runtime.Object, error) {
	obj, ok := f.objects[f.key(kind, ns, name)]
	if !ok {
		return nil, errors.New("not found")
	}
	return obj.DeepCopyObject(), nil
}

func (f *fakeBackend) Update(_ context.Context, kind, ns, name string, obj runtime.Object) error {
	f.objects[f.key(kind, ns, name)] = obj.DeepCopyObject()
	return nil
}

func (f *fakeBackend) List(context.Context, string, string, storage.ListOptions) ([]runtime.Object, string, int64, error) {
	return nil, "", 0, nil
}

func (f *fakeBackend) UpdateStatus(_ context.Context, kind, ns, name string, obj runtime.Object) error {
	f.objects[f.key(kind, ns, name)] = obj.DeepCopyObject()
	return nil
}

func (f *fakeBackend) Delete(_ context.Context, kind, ns, name string) error {
	delete(f.objects, f.key(kind, ns, name))
	return nil
}

func (f *fakeBackend) Watch(context.Context, string, string, storage.WatchOptions) (watch.Interface, error) {
	return nil, nil
}

func (f *fakeBackend) GetResourceVersion(context.Context, string, string, string) (int64, error) {
	return 1, nil
}
func (f *fakeBackend) Close() error { return nil }

func (f *fakeBackend) RequireResourceVersion(context.Context, uint64) error { return nil }

// nopLookup satisfies validation.ResourceLookup and records the namespace each lookup was
// asked for. The fixture objects reference nothing, so no validator consults it.
type nopLookup struct {
	namespaces []string
}

func (l *nopLookup) GetResource(_ context.Context, kind, namespace, name string) (runtime.Object, error) {
	l.namespaces = append(l.namespaces, namespace)
	return nil, fmt.Errorf("%s %q not found", kind, name)
}

func (l *nopLookup) GetSecret(_ context.Context, namespace, name string) (*corev1.Secret, error) {
	l.namespaces = append(l.namespaces, namespace)
	return nil, fmt.Errorf("secret %q not found", name)
}

func (l *nopLookup) GetConfigMap(_ context.Context, namespace, name string) (*corev1.ConfigMap, error) {
	l.namespaces = append(l.namespaces, namespace)
	return nil, fmt.Errorf("configmap %q not found", name)
}

// nsTeamA is the namespace the admission fixtures write into; several assertions turn on it
// reaching the validator, since a policy keyed on namespace matches nothing when it is empty.
const nsTeamA = "team-a"

// updatedPrompt is the spec change the update fixtures write, used to confirm the write landed.
const updatedPrompt = "updated"

func newAgentAdmissionStorage(backend storage.Backend) *AdmissionStorage {
	cfg := registry.ResourceConfig{
		Kind: "Agent", Resource: "agents", SingularName: "agent",
		NewFunc:     func() runtime.Object { return &arkv1alpha1.Agent{} },
		NewListFunc: func() runtime.Object { return &arkv1alpha1.AgentList{} },
	}
	inner := registry.NewGenericStorage(backend, NewRegistryTypeConverter(), cfg, GetPrinterColumnRegistry())
	return NewAdmissionStorage(inner, validation.NewValidator(&nopLookup{}), nil, mustCRDSchema("Agent"))
}

func agent(name string) *arkv1alpha1.Agent {
	return &arkv1alpha1.Agent{
		ObjectMeta: metav1.ObjectMeta{Name: name},
		Spec:       arkv1alpha1.AgentSpec{Prompt: "you are helpful"},
	}
}

// getNamespace reads RequestInfo, not the WithNamespace key.
func contextForNamespace(ns string) context.Context {
	return genericrequest.WithRequestInfo(context.Background(), &genericrequest.RequestInfo{
		Namespace: ns,
		Resource:  "agents",
		APIGroup:  arkv1alpha1.GroupVersion.Group,
	})
}

// --- tests -------------------------------------------------------------------

// Guards the original bug: nil was passed in place of createValidation, silently disabling
// every ValidatingAdmissionPolicy and validating webhook.
func TestAdmissionStorage_Create_ForwardsAdmissionCallback(t *testing.T) {
	t.Parallel()

	s := newAgentAdmissionStorage(newFakeBackend())
	ctx := contextForNamespace(nsTeamA)

	called := 0
	spy := rest.ValidateObjectFunc(func(_ context.Context, _ runtime.Object) error {
		called++
		return nil
	})

	if _, err := s.Create(ctx, agent("a1"), spy, &metav1.CreateOptions{}); err != nil {
		t.Fatalf("create: %v", err)
	}
	if called != 1 {
		t.Errorf("admission callback called %d times, want 1", called)
	}
}

func TestAdmissionStorage_Create_RejectionBlocksTheWrite(t *testing.T) {
	t.Parallel()

	backend := newFakeBackend()
	s := newAgentAdmissionStorage(backend)
	ctx := contextForNamespace(nsTeamA)

	denied := errors.New("denied by policy")
	spy := rest.ValidateObjectFunc(func(_ context.Context, _ runtime.Object) error { return denied })

	_, err := s.Create(ctx, agent("a1"), spy, &metav1.CreateOptions{})
	if !errors.Is(err, denied) {
		t.Fatalf("expected the policy rejection to surface, got %v", err)
	}
	if len(backend.objects) != 0 {
		t.Errorf("expected nothing persisted after a rejection, got %d objects", len(backend.objects))
	}
}

// Guards the ordering defect: admission ran before namespace/uid/creationTimestamp were
// populated, so a policy reading object.metadata.* saw empty strings.
func TestAdmissionStorage_Create_AdmissionSeesFullyFormedObject(t *testing.T) {
	t.Parallel()

	s := newAgentAdmissionStorage(newFakeBackend())
	ctx := contextForNamespace(nsTeamA)

	var seen metav1.Object
	spy := rest.ValidateObjectFunc(func(_ context.Context, obj runtime.Object) error {
		a, err := meta.Accessor(obj)
		if err != nil {
			return err
		}
		seen = a
		return nil
	})

	if _, err := s.Create(ctx, agent("a1"), spy, &metav1.CreateOptions{}); err != nil {
		t.Fatalf("create: %v", err)
	}
	if seen == nil {
		t.Fatal("admission callback was never invoked")
	}
	if got := seen.GetName(); got != "a1" {
		t.Errorf("name = %q, want %q", got, "a1")
	}
	if got := seen.GetNamespace(); got != nsTeamA {
		t.Errorf("namespace = %q, want %q (policies keyed on namespace match nothing when empty)", got, nsTeamA)
	}
	if seen.GetUID() == "" {
		t.Error("uid is empty; a policy reading object.metadata.uid would match nothing")
	}
	if ts := seen.GetCreationTimestamp(); ts.IsZero() {
		t.Error("creationTimestamp is zero; a policy reading it would match nothing")
	}
}

// generateName is the sharpest case: the name is server-chosen, so admission running too
// early saw "" and any naming-convention policy passed.
func TestAdmissionStorage_Create_AdmissionSeesGeneratedName(t *testing.T) {
	t.Parallel()

	s := newAgentAdmissionStorage(newFakeBackend())
	ctx := contextForNamespace(nsTeamA)

	obj := agent("")
	obj.GenerateName = "probe-"

	var seenName string
	spy := rest.ValidateObjectFunc(func(_ context.Context, o runtime.Object) error {
		a, err := meta.Accessor(o)
		if err != nil {
			return err
		}
		seenName = a.GetName()
		return nil
	})

	out, err := s.Create(ctx, obj, spy, &metav1.CreateOptions{})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	if seenName == "" {
		t.Fatal("admission saw an empty name; a naming-convention policy could never reject")
	}
	stored, err := meta.Accessor(out)
	if err != nil {
		t.Fatal(err)
	}
	if seenName != stored.GetName() {
		t.Errorf("admission saw name %q but %q was stored; policy judged a different object", seenName, stored.GetName())
	}
}

func TestAdmissionStorage_Update_ForwardsAdmissionCallback(t *testing.T) {
	t.Parallel()

	backend := newFakeBackend()
	s := newAgentAdmissionStorage(backend)
	ctx := contextForNamespace(nsTeamA)

	created, err := s.Create(ctx, agent("a1"), nil, &metav1.CreateOptions{})
	if err != nil {
		t.Fatalf("seed create: %v", err)
	}
	createdAcc, _ := meta.Accessor(created)

	called := 0
	updateValidation := rest.ValidateObjectUpdateFunc(func(_ context.Context, _, _ runtime.Object) error {
		called++
		return nil
	})

	next := agent("a1")
	next.Namespace = nsTeamA
	next.ResourceVersion = createdAcc.GetResourceVersion()
	next.Spec.Prompt = updatedPrompt

	if _, _, err := s.Update(ctx, "a1", rest.DefaultUpdatedObjectInfo(next), nil, updateValidation, false, &metav1.UpdateOptions{}); err != nil {
		t.Fatalf("update: %v", err)
	}
	if called != 1 {
		t.Errorf("update admission callback called %d times, want 1", called)
	}
}

// A PUT body omitting uid/creationTimestamp must not let a client dodge a policy keyed on them.
func TestAdmissionStorage_Update_AdmissionSeesPreservedIdentity(t *testing.T) {
	t.Parallel()

	backend := newFakeBackend()
	s := newAgentAdmissionStorage(backend)
	ctx := contextForNamespace(nsTeamA)

	created, err := s.Create(ctx, agent("a1"), nil, &metav1.CreateOptions{})
	if err != nil {
		t.Fatalf("seed create: %v", err)
	}
	createdAcc, _ := meta.Accessor(created)

	var seen metav1.Object
	updateValidation := rest.ValidateObjectUpdateFunc(func(_ context.Context, obj, _ runtime.Object) error {
		a, err := meta.Accessor(obj)
		if err != nil {
			return err
		}
		seen = a
		return nil
	})

	// Deliberately omit uid and creationTimestamp, as a hand-written PUT would.
	next := agent("a1")
	next.Namespace = nsTeamA
	next.ResourceVersion = createdAcc.GetResourceVersion()

	if _, _, err := s.Update(ctx, "a1", rest.DefaultUpdatedObjectInfo(next), nil, updateValidation, false, &metav1.UpdateOptions{}); err != nil {
		t.Fatalf("update: %v", err)
	}
	if seen == nil {
		t.Fatal("update admission callback was never invoked")
	}
	if seen.GetUID() != createdAcc.GetUID() {
		t.Errorf("uid = %q, want the stored %q", seen.GetUID(), createdAcc.GetUID())
	}
	if ts := seen.GetCreationTimestamp(); ts.IsZero() {
		t.Error("creationTimestamp was blanked out by the client's PUT body")
	}
}

// Both AdmissionStorage.Create and GenericStorage.Create call it.
func TestPrepareForCreate_Idempotent(t *testing.T) {
	t.Parallel()

	ctx := contextForNamespace(nsTeamA)
	obj := agent("a1")

	if err := registry.PrepareForCreate(ctx, obj); err != nil {
		t.Fatal(err)
	}
	firstUID, firstTS := obj.GetUID(), obj.GetCreationTimestamp()

	if err := registry.PrepareForCreate(ctx, obj); err != nil {
		t.Fatal(err)
	}
	if obj.GetUID() != firstUID {
		t.Errorf("uid changed on second call: %q -> %q", firstUID, obj.GetUID())
	}
	if secondTS := obj.GetCreationTimestamp(); !secondTS.Equal(&firstTS) {
		t.Error("creationTimestamp changed on second call")
	}
	if obj.GetNamespace() != nsTeamA {
		t.Errorf("namespace = %q, want %q", obj.GetNamespace(), nsTeamA)
	}
}

func TestPrepareForCreate_DoesNotOverrideExplicitNamespace(t *testing.T) {
	t.Parallel()

	ctx := contextForNamespace("from-context")
	obj := agent("a1")
	obj.Namespace = "explicit"

	if err := registry.PrepareForCreate(ctx, obj); err != nil {
		t.Fatal(err)
	}
	if obj.GetNamespace() != "explicit" {
		t.Errorf("namespace = %q, want %q", obj.GetNamespace(), "explicit")
	}
}

// agentWithUnknownBuiltinTool fails Ark's own validator, so it exercises the paths where admission
// is refused before the generic chain is consulted.
func agentWithUnknownBuiltinTool(name string) *arkv1alpha1.Agent {
	a := agent(name)
	a.Spec.Tools = []arkv1alpha1.AgentTool{{Type: "built-in", Name: "not-a-builtin"}}
	return a
}

// An upsert (PUT to a name that does not exist) is a create, and must be admitted as one. The
// create branch inside GenericStorage.Update receives the createValidation argument, so dropping
// it here would leave apply-style writes unenforced while ordinary POSTs stayed enforced.
func TestAdmissionStorage_Update_UpsertRunsAdmissionOnTheCreate(t *testing.T) {
	t.Parallel()

	backend := newFakeBackend()
	s := newAgentAdmissionStorage(backend)
	ctx := contextForNamespace(nsTeamA)

	var seen metav1.Object
	createValidation := rest.ValidateObjectFunc(func(_ context.Context, obj runtime.Object) error {
		a, err := meta.Accessor(obj)
		if err != nil {
			return err
		}
		seen = a
		return nil
	})

	updateCalled := 0
	updateValidation := rest.ValidateObjectUpdateFunc(func(_ context.Context, _, _ runtime.Object) error {
		updateCalled++
		return nil
	})

	_, created, err := s.Update(ctx, "fresh", rest.DefaultUpdatedObjectInfo(agent("fresh")), createValidation, updateValidation, true, &metav1.UpdateOptions{})
	if err != nil {
		t.Fatalf("upsert: %v", err)
	}
	if !created {
		t.Fatal("expected the upsert to report a create")
	}
	if seen == nil {
		t.Fatal("create admission callback was never invoked on the upsert path")
	}
	if seen.GetNamespace() != nsTeamA || seen.GetUID() == "" {
		t.Errorf("admission saw an unformed object (namespace=%q uid=%q)", seen.GetNamespace(), seen.GetUID())
	}
	if updateCalled != 0 {
		t.Errorf("update admission callback ran %d times on a create", updateCalled)
	}
}

// Ark's validator runs before the generic chain, and its rejection must stop the write outright
// rather than fall through to admission.
func TestAdmissionStorage_Update_UpsertRejectedByArkValidation(t *testing.T) {
	t.Parallel()

	backend := newFakeBackend()
	s := newAgentAdmissionStorage(backend)
	ctx := contextForNamespace(nsTeamA)

	createCalled := 0
	createValidation := rest.ValidateObjectFunc(func(_ context.Context, _ runtime.Object) error {
		createCalled++
		return nil
	})

	_, _, err := s.Update(ctx, "fresh", rest.DefaultUpdatedObjectInfo(agentWithUnknownBuiltinTool("fresh")), createValidation, nil, true, &metav1.UpdateOptions{})
	if err == nil {
		t.Fatal("expected Ark validation to reject the upsert")
	}
	if createCalled != 0 {
		t.Errorf("generic admission ran %d times after Ark validation already rejected", createCalled)
	}
	if len(backend.objects) != 0 {
		t.Errorf("expected nothing persisted after a rejection, got %d objects", len(backend.objects))
	}
}

func TestAdmissionStorage_Update_RejectedByArkValidation(t *testing.T) {
	t.Parallel()

	backend := newFakeBackend()
	s := newAgentAdmissionStorage(backend)
	ctx := contextForNamespace(nsTeamA)

	created, err := s.Create(ctx, agent("a1"), nil, &metav1.CreateOptions{})
	if err != nil {
		t.Fatalf("seed create: %v", err)
	}
	createdAcc, _ := meta.Accessor(created)

	updateCalled := 0
	updateValidation := rest.ValidateObjectUpdateFunc(func(_ context.Context, _, _ runtime.Object) error {
		updateCalled++
		return nil
	})

	next := agentWithUnknownBuiltinTool("a1")
	next.Namespace = nsTeamA
	next.ResourceVersion = createdAcc.GetResourceVersion()

	if _, _, err := s.Update(ctx, "a1", rest.DefaultUpdatedObjectInfo(next), nil, updateValidation, false, &metav1.UpdateOptions{}); err == nil {
		t.Fatal("expected Ark validation to reject the update")
	}
	if updateCalled != 0 {
		t.Errorf("generic admission ran %d times after Ark validation already rejected", updateCalled)
	}
}

// Ark validator rejections must reach the client as a 4xx, not a 500: a plain error returned
// to the apiserver REST layer is reported as Internal Server Error, so clients and controllers
// retry a request that can never succeed and 5xx alerting turns noisy.
func TestAdmissionStorage_Create_RejectionReturns4xxStatus(t *testing.T) {
	t.Parallel()

	s := newAgentAdmissionStorage(newFakeBackend())
	ctx := contextForNamespace(nsTeamA)

	_, err := s.Create(ctx, agentWithUnknownBuiltinTool("a1"), nil, &metav1.CreateOptions{})
	if err == nil {
		t.Fatal("expected Ark validation to reject the create")
	}
	if !apierrors.IsBadRequest(err) {
		t.Fatalf("want a BadRequest status (apiserver reports a bare error as 500): %v", err)
	}
	if !strings.Contains(err.Error(), "unsupported built-in tool") {
		t.Errorf("validator message not preserved verbatim: %q", err.Error())
	}
}

func TestAdmissionStorage_Update_RejectionReturns4xxStatus(t *testing.T) {
	t.Parallel()

	backend := newFakeBackend()
	s := newAgentAdmissionStorage(backend)
	ctx := contextForNamespace(nsTeamA)

	created, err := s.Create(ctx, agent("a1"), nil, &metav1.CreateOptions{})
	if err != nil {
		t.Fatalf("seed create: %v", err)
	}
	createdAcc, _ := meta.Accessor(created)

	next := agentWithUnknownBuiltinTool("a1")
	next.Namespace = nsTeamA
	next.ResourceVersion = createdAcc.GetResourceVersion()

	_, _, err = s.Update(ctx, "a1", rest.DefaultUpdatedObjectInfo(next), nil, nil, false, &metav1.UpdateOptions{})
	if err == nil {
		t.Fatal("expected Ark validation to reject the update")
	}
	if !apierrors.IsBadRequest(err) {
		t.Fatalf("want a BadRequest status (apiserver reports a bare error as 500): %v", err)
	}
	if !strings.Contains(err.Error(), "unsupported built-in tool") {
		t.Errorf("validator message not preserved verbatim: %q", err.Error())
	}
}

// An error already carrying an API status is passed through untouched, so a typed rejection
// from the generic admission chain keeps its own code rather than being flattened to 400.
func TestValidationStatusError_PassesThroughTypedStatus(t *testing.T) {
	t.Parallel()

	gr := arkv1alpha1.GroupVersion.WithResource("agents").GroupResource()
	typed := apierrors.NewConflict(gr, "a1", errors.New("boom"))

	if got := validationStatusError(typed); got != error(typed) {
		t.Errorf("typed status error was not passed through: got %v", got)
	}
	if validationStatusError(nil) != nil {
		t.Error("nil error must map to nil")
	}
	wrapped := validationStatusError(errors.New("plain validator failure"))
	if !apierrors.IsBadRequest(wrapped) {
		t.Errorf("plain error = %v, want a BadRequest status", wrapped)
	}
}

func newQueryAdmissionStorage(backend storage.Backend, lookup validation.DefaultsLookup) *AdmissionStorage {
	cfg := registry.ResourceConfig{
		Kind: "Query", Resource: "queries", SingularName: "query",
		NewFunc:     func() runtime.Object { return &arkv1alpha1.Query{} },
		NewListFunc: func() runtime.Object { return &arkv1alpha1.QueryList{} },
	}
	inner := registry.NewGenericStorage(backend, NewRegistryTypeConverter(), cfg, GetPrinterColumnRegistry())
	return NewAdmissionStorage(inner, validation.NewValidator(&nopLookup{}), lookup, mustCRDSchema("Query"))
}

func query(name string) *arkv1alpha1.Query {
	return &arkv1alpha1.Query{
		ObjectMeta: metav1.ObjectMeta{Name: name},
		Spec: arkv1alpha1.QuerySpec{
			Input:    runtime.RawExtension{Raw: []byte(`"hello"`)},
			Selector: &metav1.LabelSelector{},
		},
	}
}

// The pg-mode counterpart of the mutating webhook's TTL defaulting: a Query created without
// spec.ttl gets the value from the stored ArkConfig singleton.
func TestAdmissionStorage_Create_InjectsQueryTTLFromArkConfig(t *testing.T) {
	t.Parallel()

	backend := newFakeBackend()
	cfg := &arkv1alpha1.ArkConfig{
		ObjectMeta: metav1.ObjectMeta{Name: validation.ArkConfigSingletonName},
		Spec:       arkv1alpha1.ArkConfigSpec{QueryTTL: &metav1.Duration{Duration: 24 * time.Hour}},
	}
	if err := backend.Create(context.Background(), "ArkConfig", "", validation.ArkConfigSingletonName, cfg); err != nil {
		t.Fatalf("seed ArkConfig: %v", err)
	}

	s := newQueryAdmissionStorage(backend, &validation.StorageLookup{Backend: backend})

	out, err := s.Create(contextForNamespace(nsTeamA), query("q1"), nil, &metav1.CreateOptions{})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	stored := out.(*arkv1alpha1.Query)
	if stored.Spec.TTL == nil || stored.Spec.TTL.Duration != 24*time.Hour {
		t.Errorf("spec.ttl = %v, want 24h from the ArkConfig singleton", stored.Spec.TTL)
	}
}

func TestAdmissionStorage_Create_QueryTTLFallsBackWithoutArkConfig(t *testing.T) {
	t.Parallel()

	backend := newFakeBackend()
	s := newQueryAdmissionStorage(backend, &validation.StorageLookup{Backend: backend})

	out, err := s.Create(contextForNamespace(nsTeamA), query("q1"), nil, &metav1.CreateOptions{})
	if err != nil {
		t.Fatalf("create: %v", err)
	}
	stored := out.(*arkv1alpha1.Query)
	if stored.Spec.TTL == nil || stored.Spec.TTL.Duration != validation.DefaultTTLFallback {
		t.Errorf("spec.ttl = %v, want the hardcoded fallback %v", stored.Spec.TTL, validation.DefaultTTLFallback)
	}
}

func newArkConfigAdmissionStorage(backend storage.Backend) *AdmissionStorage {
	cfg := registry.ResourceConfig{
		Kind: "ArkConfig", Resource: "arkconfigs", SingularName: "arkconfig", ClusterScoped: true,
		NewFunc:     func() runtime.Object { return &arkv1alpha1.ArkConfig{} },
		NewListFunc: func() runtime.Object { return &arkv1alpha1.ArkConfigList{} },
	}
	inner := registry.NewGenericStorage(backend, NewRegistryTypeConverter(), cfg, GetPrinterColumnRegistry())
	return NewAdmissionStorage(inner, validation.NewValidator(&nopLookup{}), nil, mustCRDSchema("ArkConfig"))
}

func clusterScopedContext() context.Context {
	return genericrequest.WithRequestInfo(context.Background(), &genericrequest.RequestInfo{
		Resource: "arkconfigs",
		APIGroup: arkv1alpha1.GroupVersion.Group,
	})
}

// Validator parity with etcd mode: the same ValidateArkConfig rules run on the apiserver path.
func TestAdmissionStorage_Create_ArkConfigValidatedAndStoredClusterScoped(t *testing.T) {
	t.Parallel()

	backend := newFakeBackend()
	s := newArkConfigAdmissionStorage(backend)
	ctx := clusterScopedContext()

	bad := &arkv1alpha1.ArkConfig{
		ObjectMeta: metav1.ObjectMeta{Name: validation.ArkConfigSingletonName},
		Spec:       arkv1alpha1.ArkConfigSpec{QueryTTL: &metav1.Duration{Duration: -time.Second}},
	}
	if _, err := s.Create(ctx, bad, nil, &metav1.CreateOptions{}); err == nil {
		t.Fatal("expected a negative queryTTL to be rejected")
	}
	if len(backend.objects) != 0 {
		t.Fatalf("expected nothing persisted after a rejection, got %d objects", len(backend.objects))
	}

	good := &arkv1alpha1.ArkConfig{
		ObjectMeta: metav1.ObjectMeta{Name: validation.ArkConfigSingletonName},
		Spec:       arkv1alpha1.ArkConfigSpec{QueryTTL: &metav1.Duration{Duration: time.Hour}},
	}
	if _, err := s.Create(ctx, good, nil, &metav1.CreateOptions{}); err != nil {
		t.Fatalf("create: %v", err)
	}
	if _, ok := backend.objects["ArkConfig//"+validation.ArkConfigSingletonName]; !ok {
		t.Errorf("expected the singleton under an empty-namespace key, got %v", func() []string {
			keys := make([]string, 0, len(backend.objects))
			for k := range backend.objects {
				keys = append(keys, k)
			}
			return keys
		}())
	}
}

// The generic admission callback is optional -- subresource and internal writes pass nil. A nil
// callback must admit rather than panic or refuse.
func TestAdmissionStorage_Update_NilAdmissionCallbackAdmits(t *testing.T) {
	t.Parallel()

	backend := newFakeBackend()
	s := newAgentAdmissionStorage(backend)
	ctx := contextForNamespace(nsTeamA)

	created, err := s.Create(ctx, agent("a1"), nil, &metav1.CreateOptions{})
	if err != nil {
		t.Fatalf("seed create: %v", err)
	}
	createdAcc, _ := meta.Accessor(created)

	next := agent("a1")
	next.Namespace = nsTeamA
	next.ResourceVersion = createdAcc.GetResourceVersion()
	next.Spec.Prompt = updatedPrompt

	out, _, err := s.Update(ctx, "a1", rest.DefaultUpdatedObjectInfo(next), nil, nil, false, &metav1.UpdateOptions{})
	if err != nil {
		t.Fatalf("update with a nil admission callback: %v", err)
	}
	stored, ok := out.(*arkv1alpha1.Agent)
	if !ok {
		t.Fatalf("unexpected type %T", out)
	}
	if stored.Spec.Prompt != updatedPrompt {
		t.Errorf("prompt = %q, want %q", stored.Spec.Prompt, updatedPrompt)
	}
}
