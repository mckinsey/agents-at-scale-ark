/* Copyright 2025. McKinsey & Company */

package apiserver

import (
	"fmt"
	"io/fs"
	"strings"
	"sync"

	"k8s.io/apiextensions-apiserver/pkg/apis/apiextensions"
	apiextensionsv1 "k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1"
	structuralschema "k8s.io/apiextensions-apiserver/pkg/apiserver/schema"
	"k8s.io/apiextensions-apiserver/pkg/apiserver/schema/cel"
	structuraldefaulting "k8s.io/apiextensions-apiserver/pkg/apiserver/schema/defaulting"
	apiextensionsvalidation "k8s.io/apiextensions-apiserver/pkg/apiserver/validation"
	"k8s.io/apimachinery/pkg/runtime/schema"
	celconfig "k8s.io/apiserver/pkg/apis/cel"
	"sigs.k8s.io/yaml"
)

type crdSchema struct {
	structural      *structuralschema.Structural
	validator       apiextensionsvalidation.SchemaValidator
	statusValidator apiextensionsvalidation.SchemaValidator
	cel             *cel.Validator
}

type crdSchemas map[schema.GroupVersionKind]*crdSchema

var (
	crdSchemasOnce     sync.Once
	embeddedSchemas    crdSchemas
	embeddedSchemasErr error
)

func embeddedCRDSchemas() (crdSchemas, error) {
	crdSchemasOnce.Do(func() {
		sub, err := fs.Sub(crdFS, "crds")
		if err != nil {
			embeddedSchemasErr = err
			return
		}
		embeddedSchemas, embeddedSchemasErr = loadCRDSchemas(sub)
	})
	return embeddedSchemas, embeddedSchemasErr
}

func loadCRDSchemas(fsys fs.FS) (crdSchemas, error) {
	entries, err := fs.ReadDir(fsys, ".")
	if err != nil {
		return nil, fmt.Errorf("reading CRD manifests: %w", err)
	}
	out := crdSchemas{}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".yaml") {
			continue
		}
		data, err := fs.ReadFile(fsys, entry.Name())
		if err != nil {
			return nil, fmt.Errorf("reading CRD %s: %w", entry.Name(), err)
		}
		var crd apiextensionsv1.CustomResourceDefinition
		if err := yaml.Unmarshal(data, &crd); err != nil {
			return nil, fmt.Errorf("parsing CRD %s: %w", entry.Name(), err)
		}
		for _, version := range crd.Spec.Versions {
			gvk := schema.GroupVersionKind{Group: crd.Spec.Group, Version: version.Name, Kind: crd.Spec.Names.Kind}
			if version.Schema == nil || version.Schema.OpenAPIV3Schema == nil {
				return nil, fmt.Errorf("CRD %s: %s has no schema", entry.Name(), gvk)
			}
			s, err := newCRDSchema(version.Schema.OpenAPIV3Schema)
			if err != nil {
				return nil, fmt.Errorf("CRD %s: %s: %w", entry.Name(), gvk, err)
			}
			out[gvk] = s
		}
	}
	return out, nil
}

func newCRDSchema(v1Schema *apiextensionsv1.JSONSchemaProps) (*crdSchema, error) {
	var internal apiextensions.JSONSchemaProps
	if err := apiextensionsv1.Convert_v1_JSONSchemaProps_To_apiextensions_JSONSchemaProps(v1Schema, &internal, nil); err != nil {
		return nil, fmt.Errorf("converting schema: %w", err)
	}
	structural, err := structuralschema.NewStructural(&internal)
	if err != nil {
		return nil, fmt.Errorf("schema is not structural: %w", err)
	}
	if errs := structuralschema.ValidateStructural(nil, structural); len(errs) > 0 {
		return nil, fmt.Errorf("schema is not structural: %w", errs.ToAggregate())
	}
	structural = structural.DeepCopy()
	if err := structuraldefaulting.PruneDefaults(structural); err != nil {
		return nil, fmt.Errorf("pruning defaults: %w", err)
	}
	validator, _, err := apiextensionsvalidation.NewSchemaValidator(&internal)
	if err != nil {
		return nil, fmt.Errorf("building validator: %w", err)
	}
	s := &crdSchema{
		structural: structural,
		validator:  validator,
		cel:        cel.NewValidator(structural, true, celconfig.PerCallLimit),
	}
	if status, ok := internal.Properties["status"]; ok {
		s.statusValidator, _, err = apiextensionsvalidation.NewSchemaValidator(&status)
		if err != nil {
			return nil, fmt.Errorf("building status validator: %w", err)
		}
	}
	return s, nil
}

func (c crdSchemas) forResources(group string, resources []ResourceDef) (map[string]*crdSchema, error) {
	out := make(map[string]*crdSchema, len(resources))
	for _, res := range resources {
		gvk := schema.GroupVersionKind{Group: group, Version: res.Version, Kind: res.Kind}
		s, ok := c[gvk]
		if !ok {
			return nil, fmt.Errorf("no CRD schema embedded for %s", gvk)
		}
		out[res.Resource] = s
	}
	return out, nil
}
