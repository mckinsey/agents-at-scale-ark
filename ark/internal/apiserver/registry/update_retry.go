/* Copyright 2025. McKinsey & Company */

package registry

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apiserver/pkg/registry/rest"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
	"mckinsey.com/ark/internal/apiserver/metrics"
	"mckinsey.com/ark/internal/storage"
)

const (
	retryBackoffBase     = 2 * time.Millisecond
	retryBackoffCap      = 200 * time.Millisecond
	retryBackoffMaxShift = 10
)

func (s *GenericStorage) prepareUpdate(ctx context.Context, objInfo rest.UpdatedObjectInfo, updateValidation rest.ValidateObjectUpdateFunc, existing runtime.Object, name string, start time.Time) (runtime.Object, metav1.Object, error) {
	updated, err := objInfo.UpdatedObject(ctx, existing)
	if err != nil {
		metrics.RecordStorageOperation("update", s.config.Kind, "error")
		return nil, nil, fmt.Errorf("failed to get updated object: %w", err)
	}

	if pinsOtherResourceVersion(existing, updated) {
		return nil, nil, handleUpdateError(storage.ErrConflict, s.config, "update", name, start)
	}

	updatedAccessor := carryOverServerManagedFields(existing, updated)

	if err := s.validateObjectMetaUpdate(updated, existing, start); err != nil {
		return nil, nil, err
	}

	// `updated` is passed live, not copied: AdmissionStorage runs Ark's defaulting inside this
	// callback, so copying would silently drop those defaults. Upstream can copy because its
	// defaulting lives in a separate Strategy.PrepareForUpdate step; decoupling is a follow-up.
	if updateValidation != nil {
		if err := updateValidation(ctx, updated, existing); err != nil {
			metrics.RecordStorageOperation("update", s.config.Kind, "validation_error")
			return nil, nil, err
		}
	}
	return updated, updatedAccessor, nil
}

func pinsOtherResourceVersion(existing, updated runtime.Object) bool {
	existingAccessor, err := meta.Accessor(existing)
	if err != nil {
		return false
	}
	updatedAccessor, err := meta.Accessor(updated)
	if err != nil {
		return false
	}
	rv := updatedAccessor.GetResourceVersion()
	return rv != "" && rv != existingAccessor.GetResourceVersion()
}

func refreshForUpdate(sctx context.Context, backend storage.Backend, cfg ResourceConfig, namespace, name, operation string) (runtime.Object, error) {
	obj, err := backend.Get(sctx, cfg.Kind, namespace, name)
	if err == nil {
		return obj, nil
	}
	if errors.Is(err, storage.ErrNotFound) {
		metrics.RecordStorageOperation(operation, cfg.Kind, "not_found")
		return nil, apierrors.NewNotFound(schema.GroupResource{Group: arkv1alpha1.GroupVersion.Group, Resource: cfg.Resource}, name)
	}
	metrics.RecordStorageOperation(operation, cfg.Kind, "error")
	return nil, fmt.Errorf("failed to re-read %s during %s: %w", cfg.SingularName, operation, err)
}

func retriesExhausted(sctx context.Context, err error) bool {
	return !errors.Is(err, storage.ErrConflict) || sctx.Err() != nil
}

func terminalUpdateError(err error, attempt int) error {
	if attempt > 0 && (errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled)) {
		return storage.ErrConflict
	}
	return err
}

func waitBeforeRetry(sctx context.Context, attempt int) bool {
	delay := retryBackoffBase << min(attempt, retryBackoffMaxShift)
	if delay > retryBackoffCap {
		delay = retryBackoffCap
	}
	delay = delay/2 + rand.N(delay/2+1)
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-timer.C:
		return true
	case <-sctx.Done():
		return false
	}
}

func (s *StatusStorage) applyStatusUpdate(ctx context.Context, objInfo rest.UpdatedObjectInfo, existing runtime.Object, name string) error {
	updated, err := objInfo.UpdatedObject(ctx, existing)
	if err != nil {
		metrics.RecordStorageOperation("update_status", s.config.Kind, "error")
		return fmt.Errorf("failed to get updated object: %w", err)
	}

	if err := checkStatusResourceVersion(existing, updated, s.config.Resource, name); err != nil {
		metrics.RecordStorageOperation("update_status", s.config.Kind, "conflict")
		return err
	}

	var old runtime.Object
	if s.validate != nil {
		old = existing.DeepCopyObject()
	}

	if err := copyStatusOnly(existing, updated); err != nil {
		metrics.RecordStorageOperation("update_status", s.config.Kind, "error")
		return err
	}

	if s.validate != nil {
		if err := s.validate(ctx, existing, old); err != nil {
			metrics.RecordStorageOperation("update_status", s.config.Kind, "validation_error")
			return err
		}
	}
	return nil
}
