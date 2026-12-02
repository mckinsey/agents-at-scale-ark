/* Copyright 2025. McKinsey & Company */

package registry

import (
	"context"
	"strings"
	"testing"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	apimachineryvalidation "k8s.io/apimachinery/pkg/api/validation"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apiserver/pkg/registry/rest"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
)

func TestGenericStorage_Create_RejectsInvalidName(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name    string
		objName string
	}{
		{"uppercase", "UPPER"},
		{"space", "a b"},
		{"slash", "has/slash"},
		{"dot", "."},
		{"dotdot", ".."},
		{"non-ascii", "ünï"},
		{"too-long", strings.Repeat("a", 254)},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			gs, backend := newTestStorage()
			ctx := contextWithNamespace(testNS())

			agent := &arkv1alpha1.Agent{}
			agent.Name = tc.objName

			_, err := gs.Create(ctx, agent, nil, &metav1.CreateOptions{})
			if err == nil {
				t.Fatalf("expected Invalid error for name %q, got nil", tc.objName)
			}
			if !apierrors.IsInvalid(err) {
				t.Fatalf("expected apierrors.IsInvalid for name %q, got %T: %v", tc.objName, err, err)
			}
			if len(backend.objects) != 0 {
				t.Errorf("invalid object %q must not be persisted, backend has %d objects", tc.objName, len(backend.objects))
			}
		})
	}
}

func TestGenericStorage_Create_RejectsEmptyName(t *testing.T) {
	t.Parallel()
	gs, _ := newTestStorage()
	ctx := contextWithNamespace(testNS())

	agent := &arkv1alpha1.Agent{}

	_, err := gs.Create(ctx, agent, nil, &metav1.CreateOptions{})
	if err == nil {
		t.Fatal("expected Invalid error for empty name, got nil")
	}
	if !apierrors.IsInvalid(err) {
		t.Fatalf("expected apierrors.IsInvalid, got %T: %v", err, err)
	}
	if !strings.Contains(err.Error(), "name or generateName is required") {
		t.Errorf("expected upstream message, got %q", err.Error())
	}
}

func TestGenericStorage_Create_NameMessageMatchesUpstream(t *testing.T) {
	t.Parallel()
	gs, _ := newTestStorage()
	ctx := contextWithNamespace(testNS())

	agent := &arkv1alpha1.Agent{}
	agent.Name = "a b"

	_, err := gs.Create(ctx, agent, nil, &metav1.CreateOptions{})
	if err == nil {
		t.Fatal("expected error, got nil")
	}
	want := apimachineryvalidation.NameIsDNSSubdomain("a b", false)
	if len(want) == 0 {
		t.Fatal("test setup: expected upstream to reject name")
	}
	if !strings.Contains(err.Error(), want[0]) {
		t.Errorf("error %q does not contain upstream message %q", err.Error(), want[0])
	}
}

func TestGenericStorage_Create_RejectsOversizedAnnotations(t *testing.T) {
	t.Parallel()
	gs, backend := newTestStorage()
	ctx := contextWithNamespace(testNS())

	agent := &arkv1alpha1.Agent{}
	agent.Name = testAgentName
	agent.Annotations = map[string]string{
		"ark.mckinsey.com/schema": strings.Repeat("x", apimachineryvalidation.TotalAnnotationSizeLimitB+1),
	}

	_, err := gs.Create(ctx, agent, nil, &metav1.CreateOptions{})
	if err == nil {
		t.Fatal("expected Invalid error for oversized annotations, got nil")
	}
	if !apierrors.IsInvalid(err) {
		t.Fatalf("expected apierrors.IsInvalid, got %T: %v", err, err)
	}
	if len(backend.objects) != 0 {
		t.Errorf("object with oversized annotations must not be persisted")
	}
}

func TestGenericStorage_Create_RejectsInvalidLabels(t *testing.T) {
	t.Parallel()
	gs, _ := newTestStorage()
	ctx := contextWithNamespace(testNS())

	agent := &arkv1alpha1.Agent{}
	agent.Name = testAgentName
	agent.Labels = map[string]string{"bad label key": "value"}

	_, err := gs.Create(ctx, agent, nil, &metav1.CreateOptions{})
	if err == nil {
		t.Fatal("expected Invalid error for invalid label key, got nil")
	}
	if !apierrors.IsInvalid(err) {
		t.Fatalf("expected apierrors.IsInvalid, got %T: %v", err, err)
	}
}

func TestGenericStorage_Create_AcceptsValidName(t *testing.T) {
	t.Parallel()
	gs, backend := newTestStorage()
	ctx := contextWithNamespace(testNS())

	agent := &arkv1alpha1.Agent{}
	agent.Name = "valid-agent.example"

	if _, err := gs.Create(ctx, agent, nil, &metav1.CreateOptions{}); err != nil {
		t.Fatalf("valid name should be accepted, got %v", err)
	}
	if len(backend.objects) != 1 {
		t.Errorf("expected object to be persisted, backend has %d objects", len(backend.objects))
	}
}

const testGenerateNamePrefix = "test-agent-"

func TestGenericStorage_Create_GenerateNameProducesValidName(t *testing.T) {
	t.Parallel()
	gs, backend := newTestStorage()
	ctx := contextWithNamespace(testNS())

	agent := &arkv1alpha1.Agent{}
	agent.GenerateName = testGenerateNamePrefix

	if _, err := gs.Create(ctx, agent, nil, &metav1.CreateOptions{}); err != nil {
		t.Fatalf("valid generateName should be accepted, got %v", err)
	}
	if len(backend.objects) != 1 {
		t.Errorf("expected generated object to be persisted, backend has %d objects", len(backend.objects))
	}
}

func TestGenericStorage_Create_RejectsInvalidGenerateName(t *testing.T) {
	t.Parallel()
	gs, backend := newTestStorage()
	ctx := contextWithNamespace(testNS())

	agent := &arkv1alpha1.Agent{}
	agent.GenerateName = "BAD_"

	_, err := gs.Create(ctx, agent, nil, &metav1.CreateOptions{})
	if err == nil {
		t.Fatal("expected Invalid error for invalid generateName, got nil")
	}
	if !apierrors.IsInvalid(err) {
		t.Fatalf("expected apierrors.IsInvalid, got %T: %v", err, err)
	}
	if len(backend.objects) != 0 {
		t.Errorf("object with invalid generateName must not be persisted")
	}
}

func TestGenericStorage_Update_RejectsOversizedAnnotations(t *testing.T) {
	t.Parallel()
	gs, backend := newTestStorage()
	ctx := contextWithNamespace(testNS())

	existing := &arkv1alpha1.Agent{}
	existing.Name = testAgentName
	existing.Namespace = testNS()
	existing.ResourceVersion = "1"
	backend.objects[backend.key("Agent", testNS(), testAgentName)] = existing

	updated := existing.DeepCopy()
	updated.Annotations = map[string]string{
		"ark.mckinsey.com/schema": strings.Repeat("x", apimachineryvalidation.TotalAnnotationSizeLimitB+1),
	}

	_, _, err := gs.Update(ctx, testAgentName, staticUpdatedObjectInfo{obj: updated}, nil, nil, false, &metav1.UpdateOptions{})
	if err == nil {
		t.Fatal("expected Invalid error on update, got nil")
	}
	if !apierrors.IsInvalid(err) {
		t.Fatalf("expected apierrors.IsInvalid, got %T: %v", err, err)
	}
}

func TestGenericStorage_Update_AllowsLegacyInvalidName(t *testing.T) {
	t.Parallel()
	gs, backend := newTestStorage()
	ctx := contextWithNamespace(testNS())

	const legacyName = "Legacy_Name"
	existing := &arkv1alpha1.Agent{}
	existing.Name = legacyName
	existing.Namespace = testNS()
	existing.ResourceVersion = "1"
	existing.Finalizers = []string{"ark.mckinsey.com/finalizer"}
	backend.objects[backend.key("Agent", testNS(), legacyName)] = existing

	updated := existing.DeepCopy()
	updated.Finalizers = nil

	if _, _, err := gs.Update(ctx, legacyName, staticUpdatedObjectInfo{obj: updated}, nil, nil, false, &metav1.UpdateOptions{}); err != nil {
		t.Fatalf("update of object stored with a legacy invalid name should succeed, got %v", err)
	}
}

func TestGenericStorage_Update_RejectsInvalidLabels(t *testing.T) {
	t.Parallel()
	gs, backend := newTestStorage()
	ctx := contextWithNamespace(testNS())

	existing := &arkv1alpha1.Agent{}
	existing.Name = testAgentName
	existing.Namespace = testNS()
	existing.ResourceVersion = "1"
	backend.objects[backend.key("Agent", testNS(), testAgentName)] = existing

	updated := existing.DeepCopy()
	updated.Labels = map[string]string{"bad label key": "value"}

	_, _, err := gs.Update(ctx, testAgentName, staticUpdatedObjectInfo{obj: updated}, nil, nil, false, &metav1.UpdateOptions{})
	if !apierrors.IsInvalid(err) {
		t.Fatalf("expected apierrors.IsInvalid, got %T: %v", err, err)
	}
}

type staticUpdatedObjectInfo struct {
	obj runtime.Object
}

func (s staticUpdatedObjectInfo) Preconditions() *metav1.Preconditions { return nil }

func (s staticUpdatedObjectInfo) UpdatedObject(_ context.Context, _ runtime.Object) (runtime.Object, error) {
	return s.obj, nil
}

var _ rest.UpdatedObjectInfo = staticUpdatedObjectInfo{}
