/* Copyright 2025. McKinsey & Company */

package apiserver

import (
	"context"
	"fmt"
	"io/fs"
	"strings"
	"sync"

	"k8s.io/apiextensions-apiserver/pkg/apis/apiextensions"
	apiextensionsv1 "k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1"
	structuralschema "k8s.io/apiextensions-apiserver/pkg/apiserver/schema"
	"k8s.io/apiextensions-apiserver/pkg/apiserver/schema/cel"
	"k8s.io/apiextensions-apiserver/pkg/apiserver/schema/cel/model"
	structuraldefaulting "k8s.io/apiextensions-apiserver/pkg/apiserver/schema/defaulting"
	structurallisttype "k8s.io/apiextensions-apiserver/pkg/apiserver/schema/listtype"
	schemaobjectmeta "k8s.io/apiextensions-apiserver/pkg/apiserver/schema/objectmeta"
	apiextensionsvalidation "k8s.io/apiextensions-apiserver/pkg/apiserver/validation"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/util/validation/field"
	celconfig "k8s.io/apiserver/pkg/apis/cel"
	"k8s.io/apiserver/pkg/cel/common"
	"sigs.k8s.io/yaml"
)

type crdSchema struct {
	gvk             schema.GroupVersionKind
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
			s.gvk = gvk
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

func (c *crdSchema) toUnstructured(obj runtime.Object) (map[string]any, error) {
	u, err := runtime.DefaultUnstructuredConverter.ToUnstructured(obj)
	if err != nil {
		return nil, apierrors.NewInternalError(fmt.Errorf("converting %s to unstructured: %w", c.gvk.Kind, err))
	}
	structuraldefaulting.PruneNonNullableNullsWithoutDefaults(u, c.structural)
	return u, nil
}

func (c *crdSchema) applyDefaults(obj runtime.Object) error {
	u, err := c.toUnstructured(obj)
	if err != nil {
		return err
	}
	status, hasStatus := u["status"]
	delete(u, "status")
	structuraldefaulting.Default(u, c.structural)
	if hasStatus {
		u["status"] = status
	}
	return c.fromUnstructured(u, obj)
}

func (c *crdSchema) applyStatusDefaults(obj runtime.Object) error {
	u, err := c.toUnstructured(obj)
	if err != nil {
		return err
	}
	statusSchema, ok := c.structural.Properties["status"]
	if !ok {
		return nil
	}
	if status, ok := u["status"]; ok {
		structuraldefaulting.Default(status, &statusSchema)
	}
	return c.fromUnstructured(u, obj)
}

func (c *crdSchema) fromUnstructured(u map[string]any, obj runtime.Object) error {
	if err := runtime.DefaultUnstructuredConverter.FromUnstructured(u, obj); err != nil {
		return apierrors.NewInternalError(fmt.Errorf("applying %s schema defaults: %w", c.gvk.Kind, err))
	}
	return nil
}

func (c *crdSchema) admitStatusUpdate(ctx context.Context, obj, old runtime.Object) error {
	if err := c.applyStatusDefaults(obj); err != nil {
		return err
	}
	return c.validateStatusUpdate(ctx, obj, old)
}

func (c *crdSchema) validateCreate(ctx context.Context, obj runtime.Object) error {
	u, err := c.toUnstructured(obj)
	if err != nil {
		return err
	}
	errs := apiextensionsvalidation.ValidateCustomResource(nil, u, c.validator)
	errs = append(errs, schemaobjectmeta.Validate(ctx, nil, u, c.structural, false)...)
	errs = append(errs, structurallisttype.ValidateListSetsAndMaps(nil, c.structural, u)...)
	errs = append(errs, c.celErrors(ctx, errs, u, nil)...)
	return c.invalid(obj, errs)
}

func (c *crdSchema) validateUpdate(ctx context.Context, obj, old runtime.Object) error {
	u, uOld, err := c.toUnstructuredPair(obj, old)
	if err != nil {
		return err
	}
	correlated := common.NewCorrelatedObject(u, uOld, &model.Structural{Structural: c.structural})
	errs := apiextensionsvalidation.ValidateCustomResourceUpdate(nil, u, uOld, c.validator, apiextensionsvalidation.WithRatcheting(correlated))
	errs = append(errs, schemaobjectmeta.Validate(ctx, nil, u, c.structural, false)...)
	errs = append(errs, c.listErrors(u, uOld)...)
	errs = append(errs, c.celErrors(ctx, errs, u, uOld, cel.WithRatcheting(correlated))...)
	return c.invalid(obj, errs)
}

func (c *crdSchema) validateStatusUpdate(ctx context.Context, obj, old runtime.Object) error {
	u, uOld, err := c.toUnstructuredPair(obj, old)
	if err != nil {
		return err
	}
	correlated := common.NewCorrelatedObject(u, uOld, &model.Structural{Structural: c.structural})
	var errs field.ErrorList
	if status, ok := u["status"]; ok && c.statusValidator != nil {
		errs = apiextensionsvalidation.ValidateCustomResourceUpdate(field.NewPath("status"), status, uOld["status"], c.statusValidator, apiextensionsvalidation.WithRatcheting(correlated.Key("status")))
	}
	errs = append(errs, c.listErrors(u, uOld)...)
	errs = append(errs, c.celErrors(ctx, errs, u, uOld, cel.WithRatcheting(correlated))...)
	return c.invalid(obj, errs)
}

func (c *crdSchema) listErrors(u, uOld map[string]any) field.ErrorList {
	errs := structurallisttype.ValidateListSetsAndMaps(nil, c.structural, u)
	if len(errs) == 0 || len(structurallisttype.ValidateListSetsAndMaps(nil, c.structural, uOld)) > 0 {
		return nil
	}
	return errs
}

func (c *crdSchema) toUnstructuredPair(obj, old runtime.Object) (map[string]any, map[string]any, error) {
	u, err := c.toUnstructured(obj)
	if err != nil {
		return nil, nil, err
	}
	uOld, err := c.toUnstructured(old)
	if err != nil {
		return nil, nil, err
	}
	return u, uOld, nil
}

func (c *crdSchema) celErrors(ctx context.Context, prior field.ErrorList, u, uOld map[string]any, opts ...cel.Option) field.ErrorList {
	if c.cel == nil {
		return nil
	}
	if blocking := blockingError(prior); blocking != nil {
		return field.ErrorList{blocking}
	}
	var oldObj any
	if uOld != nil {
		oldObj = uOld
	}
	errs, _ := c.cel.Validate(ctx, nil, c.structural, u, oldObj, celconfig.RuntimeCELCostBudget, opts...)
	return errs
}

func blockingError(errs field.ErrorList) *field.Error {
	for _, err := range errs {
		switch err.Type {
		case field.ErrorTypeNotSupported, field.ErrorTypeRequired, field.ErrorTypeTooLong, field.ErrorTypeTooMany, field.ErrorTypeTypeInvalid:
			return field.Invalid(nil, nil, "some validation rules were not checked because the object was invalid; correct the existing errors to complete validation")
		}
	}
	return nil
}

func (c *crdSchema) invalid(obj runtime.Object, errs field.ErrorList) error {
	if len(errs) == 0 {
		return nil
	}
	name := ""
	if accessor, err := meta.Accessor(obj); err == nil {
		name = accessor.GetName()
	}
	return apierrors.NewInvalid(c.gvk.GroupKind(), name, errs)
}
