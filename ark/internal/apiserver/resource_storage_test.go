/* Copyright 2025. McKinsey & Company */

package apiserver

import (
	"testing"

	"k8s.io/apiserver/pkg/registry/rest"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
	"mckinsey.com/ark/internal/apiserver/registry"
	"mckinsey.com/ark/internal/validation"
)

func TestResourceStorage_WrapsEveryResourceAndItsStatus(t *testing.T) {
	backend := newFakeBackend()
	lookup := &validation.StorageLookup{Backend: backend}
	v := validation.NewValidator(lookup)

	schemas, err := embeddedCRDSchemas()
	if err != nil {
		t.Fatal(err)
	}
	for _, resources := range [][]ResourceDef{V1Alpha1Resources, V1PreAlpha1Resources} {
		resourceSchemas, err := schemas.forResources(arkv1alpha1.GroupVersion.Group, resources)
		if err != nil {
			t.Fatal(err)
		}
		got := resourceStorage(backend, NewRegistryTypeConverter(), resources, resourceSchemas, v, lookup)
		if len(got) != 2*len(resources) {
			t.Fatalf("storage map has %d entries, want %d", len(got), 2*len(resources))
		}
		for _, res := range resources {
			assertResourceStorage(t, got, res, resourceSchemas[res.Resource], lookup)
		}
	}
}

func assertResourceStorage(t *testing.T, got map[string]rest.Storage, res ResourceDef, schema *crdSchema, lookup validation.DefaultsLookup) {
	t.Helper()
	main, ok := got[res.Resource].(*AdmissionStorage)
	if !ok {
		t.Fatalf("%s: main storage is %T, want *AdmissionStorage", res.Resource, got[res.Resource])
	}
	if _, ok := got[res.Resource].(rest.CollectionDeleter); !ok {
		t.Errorf("%s: main storage does not serve deletecollection", res.Resource)
	}
	if main.schema == nil || main.schema != schema {
		t.Errorf("%s: admission storage lacks its CRD schema", res.Resource)
	}
	if main.lookup != lookup {
		t.Errorf("%s: admission storage lacks the ArkConfig lookup", res.Resource)
	}
	if main.NamespaceScoped() == res.ClusterScoped {
		t.Errorf("%s: NamespaceScoped()=%v with ClusterScoped=%v", res.Resource, main.NamespaceScoped(), res.ClusterScoped)
	}
	if _, ok := got[res.Resource+"/status"].(*registry.StatusStorage); !ok {
		t.Errorf("%s/status: storage is %T, want *registry.StatusStorage", res.Resource, got[res.Resource+"/status"])
	}
}
