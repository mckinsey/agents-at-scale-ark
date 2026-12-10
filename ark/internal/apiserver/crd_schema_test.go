/* Copyright 2025. McKinsey & Company */

package apiserver

import (
	"context"
	"strings"
	"testing"
	"testing/fstest"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
	arkv1prealpha1 "mckinsey.com/ark/api/v1prealpha1"
)

func mustCRDSchema(kind string) *crdSchema {
	schemas, err := embeddedCRDSchemas()
	if err != nil {
		panic(err)
	}
	s, ok := schemas[arkv1alpha1.GroupVersion.WithKind(kind)]
	if !ok {
		panic("no embedded CRD schema for " + kind)
	}
	return s
}

func mustResourceSchemas(resources []ResourceDef) map[string]*crdSchema {
	schemas, err := embeddedCRDSchemas()
	if err != nil {
		panic(err)
	}
	out, err := schemas.forResources(arkv1alpha1.GroupVersion.Group, resources)
	if err != nil {
		panic(err)
	}
	return out
}

func crdManifest(kind, version, versionSchema string) string {
	return `apiVersion: apiextensions.k8s.io/v1
kind: CustomResourceDefinition
metadata:
  name: things.ark.mckinsey.com
spec:
  group: ark.mckinsey.com
  names:
    kind: ` + kind + `
    plural: things
  scope: Namespaced
  versions:
  - name: ` + version + `
    served: true
    storage: true
` + versionSchema
}

func TestEmbeddedCRDSchemas_CoverEveryServedResource(t *testing.T) {
	schemas, err := embeddedCRDSchemas()
	if err != nil {
		t.Fatalf("loading embedded CRD schemas: %v", err)
	}
	for _, tc := range []struct {
		group     string
		resources []ResourceDef
	}{
		{arkv1alpha1.GroupVersion.Group, V1Alpha1Resources},
		{arkv1prealpha1.GroupVersion.Group, V1PreAlpha1Resources},
	} {
		got, err := schemas.forResources(tc.group, tc.resources)
		if err != nil {
			t.Fatalf("forResources: %v", err)
		}
		for _, res := range tc.resources {
			s := got[res.Resource]
			if s == nil || s.structural == nil || s.validator == nil || s.statusValidator == nil {
				t.Errorf("%s/%s: incomplete schema %+v", res.Version, res.Kind, s)
			}
		}
	}
}

func TestEmbeddedCRDSchemas_CELValidatorOnlyWhereRulesExist(t *testing.T) {
	schemas, err := embeddedCRDSchemas()
	if err != nil {
		t.Fatal(err)
	}
	if schemas[arkv1alpha1.GroupVersion.WithKind("MCPServer")].cel == nil {
		t.Fatalf("MCPServer declares x-kubernetes-validations, expected a CEL validator")
	}
	if schemas[arkv1alpha1.GroupVersion.WithKind("Agent")].cel != nil {
		t.Fatalf("Agent declares no x-kubernetes-validations, expected no CEL validator")
	}
}

func TestLoadCRDSchemas_NoStatusValidatorWithoutStatusSchema(t *testing.T) {
	fsys := fstest.MapFS{"thing.yaml": {Data: []byte(crdManifest("Thing", "v1alpha1", `    schema:
      openAPIV3Schema:
        type: object
`))}}
	schemas, err := loadCRDSchemas(fsys)
	if err != nil {
		t.Fatal(err)
	}
	if schemas[schema.GroupVersionKind{Group: "ark.mckinsey.com", Version: "v1alpha1", Kind: "Thing"}].statusValidator != nil {
		t.Fatalf("expected no status validator for a schema without status")
	}
}

func TestCRDSchemas_ForResourcesRejectsMissingKind(t *testing.T) {
	schemas, err := embeddedCRDSchemas()
	if err != nil {
		t.Fatal(err)
	}
	_, err = schemas.forResources(arkv1alpha1.GroupVersion.Group, []ResourceDef{{Kind: "A2AServer", Resource: "a2aservers", Version: "v1alpha1"}})
	if err == nil || !strings.Contains(err.Error(), "A2AServer") {
		t.Fatalf("expected an error naming the kind served without a schema, got %v", err)
	}
	if _, ok := schemas[schema.GroupVersionKind{Group: arkv1prealpha1.GroupVersion.Group, Version: "v1prealpha1", Kind: "A2AServer"}]; !ok {
		t.Fatalf("A2AServer v1prealpha1 schema missing")
	}
}

func TestLoadCRDSchemas_RejectsBrokenManifests(t *testing.T) {
	for name, versionSchema := range map[string]string{
		"no schema": "",
		"not structural": `    schema:
      openAPIV3Schema:
        type: object
        properties:
          spec:
            properties:
              transport:
                type: string
`,
	} {
		t.Run(name, func(t *testing.T) {
			fsys := fstest.MapFS{"thing.yaml": {Data: []byte(crdManifest("Thing", "v1alpha1", versionSchema))}}
			if _, err := loadCRDSchemas(fsys); err == nil || !strings.Contains(err.Error(), "Thing") {
				t.Fatalf("expected an error naming the kind, got %v", err)
			}
		})
	}
}

func TestLoadCRDSchemas_IgnoresNonYAMLFiles(t *testing.T) {
	fsys := fstest.MapFS{
		"README.md": {Data: []byte("not a CRD")},
		"thing.yaml": {Data: []byte(crdManifest("Thing", "v1alpha1", `    schema:
      openAPIV3Schema:
        type: object
`))},
	}
	schemas, err := loadCRDSchemas(fsys)
	if err != nil {
		t.Fatal(err)
	}
	if len(schemas) != 1 {
		t.Fatalf("expected one schema, got %d", len(schemas))
	}
}

func setListSchema(t *testing.T) *crdSchema {
	t.Helper()
	fsys := fstest.MapFS{"thing.yaml": {Data: []byte(crdManifest("Thing", "v1alpha1", `    schema:
      openAPIV3Schema:
        type: object
        properties:
          spec:
            type: object
            properties:
              tags:
                type: array
                items:
                  type: string
                x-kubernetes-list-type: set
`))}}
	schemas, err := loadCRDSchemas(fsys)
	if err != nil {
		t.Fatal(err)
	}
	return schemas[schema.GroupVersionKind{Group: "ark.mckinsey.com", Version: "v1alpha1", Kind: "Thing"}]
}

func thingWithTags(tags ...any) *unstructured.Unstructured {
	return &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "ark.mckinsey.com/v1alpha1",
		"kind":       "Thing",
		"metadata":   map[string]any{"name": "t"},
		"spec":       map[string]any{"tags": tags},
	}}
}

func TestCRDSchema_ListSetEnforcedAndRatcheted(t *testing.T) {
	s := setListSchema(t)
	ctx := context.Background()

	err := s.validateCreate(ctx, thingWithTags("a", "a"))
	if !apierrors.IsInvalid(err) || !strings.Contains(err.Error(), "spec.tags[1]") {
		t.Fatalf("want a duplicate in a set list rejected, got %v", err)
	}
	if err := s.validateUpdate(ctx, thingWithTags("a", "a", "b"), thingWithTags("a", "a")); err != nil {
		t.Errorf("a set list already invalid in the stored object must be ratcheted, got %v", err)
	}
	if err := s.validateUpdate(ctx, thingWithTags("a", "a"), thingWithTags("a")); !apierrors.IsInvalid(err) {
		t.Errorf("a new duplicate must be rejected on update, got %v", err)
	}
}
