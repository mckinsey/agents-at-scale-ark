/* Copyright 2025. McKinsey & Company */

package registry

import (
	"fmt"
	"strings"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	apimachineryvalidation "k8s.io/apimachinery/pkg/api/validation"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	metav1validation "k8s.io/apimachinery/pkg/apis/meta/v1/validation"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/util/validation"
	"k8s.io/apimachinery/pkg/util/validation/field"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
	"mckinsey.com/ark/internal/apiserver/metrics"
)

// validateObjectMeta applies the standard kube-apiserver ObjectMeta validation that the
// PostgreSQL-backed storage path would otherwise skip, mirroring rest.BeforeCreate: name
// format (RFC 1123 subdomain), 253-character name limit, total annotation size (256 KiB),
// and label key/value syntax.
//
// It expects name generation to have already run, so an empty name yields the same
// "name or generateName is required" error as upstream.
func (s *GenericStorage) validateObjectMeta(obj runtime.Object, operation string, start time.Time) error {
	accessor, err := meta.Accessor(obj)
	if err != nil {
		return fmt.Errorf("failed to access object metadata: %w", err)
	}
	errs := apimachineryvalidation.ValidateObjectMetaAccessor(
		accessor,
		!s.config.ClusterScoped,
		apimachineryvalidation.NameIsDNSSubdomain,
		field.NewPath("metadata"),
	)
	return s.invalidMeta(accessor, errs, operation, start)
}

func (s *GenericStorage) validateObjectMetaUpdate(updated, existing runtime.Object, start time.Time) error {
	newAccessor, err := meta.Accessor(updated)
	if err != nil {
		return fmt.Errorf("failed to access object metadata: %w", err)
	}
	oldAccessor, err := meta.Accessor(existing)
	if err != nil {
		return fmt.Errorf("failed to access object metadata: %w", err)
	}

	fldPath := field.NewPath("metadata")
	labelsPath := fldPath.Child("labels")
	oldLabels := oldAccessor.GetLabels()
	var errs field.ErrorList
	for k, v := range newAccessor.GetLabels() {
		old, existed := oldLabels[k]
		if !existed {
			errs = append(errs, metav1validation.ValidateLabelName(k, labelsPath)...)
		}
		if !existed || old != v {
			for _, msg := range validation.IsValidLabelValue(v) {
				errs = append(errs, field.Invalid(labelsPath, v, msg))
			}
		}
	}

	newAnnotations := newAccessor.GetAnnotations()
	oldAnnotations := oldAccessor.GetAnnotations()
	for k := range newAnnotations {
		if _, ok := oldAnnotations[k]; ok {
			continue
		}
		for _, msg := range validation.IsQualifiedName(strings.ToLower(k)) {
			errs = append(errs, field.Invalid(fldPath.Child("annotations"), k, msg))
		}
	}
	newSize := annotationsSize(newAnnotations)
	if newSize > apimachineryvalidation.TotalAnnotationSizeLimitB && newSize > annotationsSize(oldAnnotations) {
		errs = append(errs, field.TooLong(fldPath.Child("annotations"), "", apimachineryvalidation.TotalAnnotationSizeLimitB))
	}

	return s.invalidMeta(newAccessor, errs, "update", start)
}

func (s *GenericStorage) invalidMeta(accessor metav1.Object, errs field.ErrorList, operation string, start time.Time) error {
	if len(errs) == 0 {
		return nil
	}
	metrics.RecordStorageOperation(operation, s.config.Kind, "invalid")
	metrics.RecordStorageLatency(operation, s.config.Kind, start)
	gk := schema.GroupKind{Group: arkv1alpha1.GroupVersion.Group, Kind: s.config.Kind}
	return apierrors.NewInvalid(gk, accessor.GetName(), errs)
}

func annotationsSize(annotations map[string]string) int {
	size := 0
	for k, v := range annotations {
		size += len(k) + len(v)
	}
	return size
}
