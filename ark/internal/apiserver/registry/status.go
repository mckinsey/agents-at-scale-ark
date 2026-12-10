/* Copyright 2025. McKinsey & Company */

package registry

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apiserver/pkg/registry/rest"
	"k8s.io/apiserver/pkg/util/dryrun"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
	"mckinsey.com/ark/internal/apiserver/metrics"
	"mckinsey.com/ark/internal/storage"
)

type StatusValidateFunc func(ctx context.Context, obj, old runtime.Object) error

type StatusStorage struct {
	backend   storage.Backend
	converter storage.TypeConverter
	config    ResourceConfig
	validate  StatusValidateFunc
}

var (
	_ rest.Storage = &StatusStorage{}
	_ rest.Getter  = &StatusStorage{}
	_ rest.Updater = &StatusStorage{}
	_ rest.Scoper  = &StatusStorage{}
)

func NewStatusStorage(backend storage.Backend, converter storage.TypeConverter, config ResourceConfig) *StatusStorage {
	return &StatusStorage{
		backend:   backend,
		converter: converter,
		config:    config,
	}
}

func (s *StatusStorage) WithValidation(validate StatusValidateFunc) *StatusStorage {
	s.validate = validate
	return s
}

func (s *StatusStorage) New() runtime.Object {
	return s.config.NewFunc()
}

func (s *StatusStorage) Destroy() {}

func (s *StatusStorage) NamespaceScoped() bool {
	return !s.config.ClusterScoped
}

func (s *StatusStorage) Get(ctx context.Context, name string, options *metav1.GetOptions) (runtime.Object, error) {
	return getResource(ctx, s.backend, s.config, name, options, "get_status")
}

func (s *StatusStorage) Update(ctx context.Context, name string, objInfo rest.UpdatedObjectInfo, createValidation rest.ValidateObjectFunc, updateValidation rest.ValidateObjectUpdateFunc, forceAllowCreate bool, options *metav1.UpdateOptions) (runtime.Object, bool, error) {
	start := time.Now()
	namespace := s.config.namespace(ctx)

	sctx, cancel := storageContext(ctx)
	defer cancel()
	existing, err := s.backend.Get(sctx, s.config.Kind, namespace, name)
	if err != nil {
		metrics.RecordStorageOperation("update_status", s.config.Kind, "not_found")
		return nil, false, apierrors.NewNotFound(schema.GroupResource{Group: arkv1alpha1.GroupVersion.Group, Resource: s.config.Resource}, name)
	}

	updated, err := objInfo.UpdatedObject(ctx, existing)
	if err != nil {
		metrics.RecordStorageOperation("update_status", s.config.Kind, "error")
		return nil, false, fmt.Errorf("failed to get updated object: %w", err)
	}

	if err := checkStatusResourceVersion(existing, updated, s.config.Resource, name); err != nil {
		metrics.RecordStorageOperation("update_status", s.config.Kind, "conflict")
		return nil, false, err
	}

	var old runtime.Object
	if s.validate != nil {
		old = existing.DeepCopyObject()
	}

	if err := copyStatusOnly(existing, updated); err != nil {
		metrics.RecordStorageOperation("update_status", s.config.Kind, "error")
		return nil, false, err
	}

	if s.validate != nil {
		if err := s.validate(ctx, existing, old); err != nil {
			metrics.RecordStorageOperation("update_status", s.config.Kind, "validation_error")
			return nil, false, err
		}
	}

	accessor, err := meta.Accessor(existing)
	if err != nil {
		metrics.RecordStorageOperation("update_status", s.config.Kind, "error")
		return nil, false, fmt.Errorf("failed to access object metadata: %w", err)
	}

	if options != nil && dryrun.IsDryRun(options.DryRun) {
		metrics.RecordStorageOperation("update_status", s.config.Kind, "dry_run")
		metrics.RecordStorageLatency("update_status", s.config.Kind, start)
		return existing, false, nil
	}

	if err := s.backend.UpdateStatus(sctx, s.config.Kind, namespace, name, existing); err != nil {
		return nil, false, handleUpdateError(err, s.config, "update_status", name, start)
	}

	metrics.RecordStorageOperation("update_status", s.config.Kind, "success")
	metrics.RecordStorageLatency("update_status", s.config.Kind, start)
	result, err := s.backend.Get(sctx, s.config.Kind, namespace, accessor.GetName())
	if err != nil {
		return nil, false, apierrors.NewNotFound(schema.GroupResource{Group: arkv1alpha1.GroupVersion.Group, Resource: s.config.Resource}, name)
	}
	return result, false, nil
}

func checkStatusResourceVersion(existing, updated runtime.Object, resource, name string) error {
	existingAccessor, err := meta.Accessor(existing)
	if err != nil {
		return fmt.Errorf("failed to access object metadata: %w", err)
	}
	updatedAccessor, err := meta.Accessor(updated)
	if err != nil {
		return fmt.Errorf("failed to access object metadata: %w", err)
	}
	rv := updatedAccessor.GetResourceVersion()
	if rv == "" || rv == existingAccessor.GetResourceVersion() {
		return nil
	}
	gr := schema.GroupResource{Group: arkv1alpha1.GroupVersion.Group, Resource: resource}
	return apierrors.NewConflict(gr, name, fmt.Errorf("the object has been modified; please apply your changes to the latest version and try again"))
}

func copyStatusOnly(dst, src runtime.Object) error {
	srcData, err := json.Marshal(src)
	if err != nil {
		return fmt.Errorf("failed to marshal source: %w", err)
	}
	dstData, err := json.Marshal(dst)
	if err != nil {
		return fmt.Errorf("failed to marshal destination: %w", err)
	}

	var srcMap map[string]json.RawMessage
	var dstMap map[string]json.RawMessage
	if err := json.Unmarshal(srcData, &srcMap); err != nil {
		return fmt.Errorf("failed to parse source: %w", err)
	}
	if err := json.Unmarshal(dstData, &dstMap); err != nil {
		return fmt.Errorf("failed to parse destination: %w", err)
	}

	if status, ok := srcMap["status"]; ok {
		dstMap["status"] = status
	}

	merged, err := json.Marshal(dstMap)
	if err != nil {
		return fmt.Errorf("failed to marshal merged: %w", err)
	}
	target := reflect.ValueOf(dst)
	if target.Kind() != reflect.Pointer || target.IsNil() {
		return fmt.Errorf("destination must be a non-nil pointer, got %T", dst)
	}
	target.Elem().Set(reflect.Zero(target.Elem().Type()))
	return json.Unmarshal(merged, dst)
}
