/* Copyright 2025. McKinsey & Company */

package registry

import (
	"fmt"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	apimachineryvalidation "k8s.io/apimachinery/pkg/api/validation"
	metav1validation "k8s.io/apimachinery/pkg/apis/meta/v1/validation"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/util/validation/field"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
	"mckinsey.com/ark/internal/apiserver/metrics"
)

// validateObjectMeta applies the standard kube-apiserver ObjectMeta validation that the
// PostgreSQL-backed storage path would otherwise skip. On create it mirrors rest.BeforeCreate:
// name format (RFC 1123 subdomain), 253-character name limit, total annotation size (256 KiB),
// and label key/value syntax. On update it mirrors ValidateObjectMetaAccessorUpdate and checks
// only labels and annotations, so objects stored before this validation existed stay
// updatable, including the finalizer removal needed to delete them.
//
// Create expects name generation to have already run, so an empty name yields the same
// "name or generateName is required" error as upstream. On failure it records the
// operation's "invalid" outcome and latency, then returns a 422 Invalid status error
// whose field messages match kube-apiserver.
func (s *GenericStorage) validateObjectMeta(obj runtime.Object, operation string, start time.Time) error {
	accessor, err := meta.Accessor(obj)
	if err != nil {
		return fmt.Errorf("failed to access object metadata: %w", err)
	}

	fldPath := field.NewPath("metadata")
	var errs field.ErrorList
	if operation == "update" {
		errs = append(errs, metav1validation.ValidateLabels(accessor.GetLabels(), fldPath.Child("labels"))...)
		errs = append(errs, apimachineryvalidation.ValidateAnnotations(accessor.GetAnnotations(), fldPath.Child("annotations"))...)
	} else {
		errs = apimachineryvalidation.ValidateObjectMetaAccessor(
			accessor,
			!s.config.ClusterScoped,
			apimachineryvalidation.NameIsDNSSubdomain,
			fldPath,
		)
	}
	if len(errs) == 0 {
		return nil
	}

	metrics.RecordStorageOperation(operation, s.config.Kind, "invalid")
	metrics.RecordStorageLatency(operation, s.config.Kind, start)
	gk := schema.GroupKind{Group: arkv1alpha1.GroupVersion.Group, Kind: s.config.Kind}
	return apierrors.NewInvalid(gk, accessor.GetName(), errs)
}
