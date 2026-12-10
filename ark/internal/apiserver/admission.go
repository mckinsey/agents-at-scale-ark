package apiserver

import (
	"context"
	"errors"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apiserver/pkg/registry/rest"
	"k8s.io/apiserver/pkg/warning"

	"mckinsey.com/ark/internal/apiserver/registry"
	"mckinsey.com/ark/internal/validation"
)

// validationStatusError maps an Ark validator rejection to a 4xx StatusError. Validators
// return plain errors; returned bare, the apiserver REST layer reports them as HTTP 500,
// so clients and controllers treat a non-retryable rejection as a server fault. An error
// already carrying an API status is passed through unchanged.
func validationStatusError(err error) error {
	if err == nil {
		return nil
	}
	var apiStatus apierrors.APIStatus
	if errors.As(err, &apiStatus) {
		return err
	}
	return apierrors.NewBadRequest(err.Error())
}

type AdmissionStorage struct {
	*registry.GenericStorage
	validator *validation.Validator
	lookup    validation.DefaultsLookup
	schema    *crdSchema
}

func NewAdmissionStorage(inner *registry.GenericStorage, validator *validation.Validator, lookup validation.DefaultsLookup, schema *crdSchema) *AdmissionStorage {
	return &AdmissionStorage{GenericStorage: inner, validator: validator, lookup: lookup, schema: schema}
}

// Create order matters: PrepareForCreate, then Ark defaulting/validation, then the generic
// admission callback inside GenericStorage.Create. Ark validators resolve valueFrom refs
// against obj.GetNamespace(), so the object must be formed before they run.
func (s *AdmissionStorage) Create(ctx context.Context, obj runtime.Object, createValidation rest.ValidateObjectFunc, options *metav1.CreateOptions) (runtime.Object, error) {
	if err := registry.PrepareForCreate(ctx, obj); err != nil {
		return nil, err
	}
	if err := s.schema.applyDefaults(obj); err != nil {
		return nil, err
	}
	validation.ApplyDefaults(ctx, obj, s.lookup)
	if err := s.schema.validateCreate(ctx, obj); err != nil {
		return nil, err
	}
	warnings, err := s.validator.Validate(ctx, obj)
	if err != nil {
		return nil, validationStatusError(err)
	}
	for _, w := range warnings {
		warning.AddWarning(ctx, "", w)
	}
	// Dropping createValidation silently disables all admission-chain policy.
	return s.GenericStorage.Create(ctx, obj, createValidation, options)
}

func (s *AdmissionStorage) Update(ctx context.Context, name string, objInfo rest.UpdatedObjectInfo, createValidation rest.ValidateObjectFunc, updateValidation rest.ValidateObjectUpdateFunc, forceAllowCreate bool, options *metav1.UpdateOptions) (runtime.Object, bool, error) {
	// Each closure runs Ark's defaulting/validation, then chains to the generic
	// validating-admission callback.
	admissionCreate := func(ctx context.Context, obj runtime.Object) error {
		if err := s.schema.applyDefaults(obj); err != nil {
			return err
		}
		validation.ApplyDefaults(ctx, obj, s.lookup)
		if err := s.schema.validateCreate(ctx, obj); err != nil {
			return err
		}
		warnings, err := s.validator.Validate(ctx, obj)
		for _, w := range warnings {
			warning.AddWarning(ctx, "", w)
		}
		if err != nil {
			return validationStatusError(err)
		}
		if createValidation != nil {
			return createValidation(ctx, obj)
		}
		return nil
	}
	admissionUpdate := func(ctx context.Context, obj, old runtime.Object) error {
		if err := s.schema.applyDefaults(obj); err != nil {
			return err
		}
		validation.ApplyDefaults(ctx, obj, s.lookup)
		if err := s.schema.validateUpdate(ctx, obj, old); err != nil {
			return err
		}
		ctx = validation.ServiceAccountAuthzContextForUpdate(ctx, old, obj)
		ctx = validation.CrossNamespaceRefContextForUpdate(ctx, old, obj)
		warnings, err := s.validator.Validate(ctx, obj)
		for _, w := range warnings {
			warning.AddWarning(ctx, "", w)
		}
		if err != nil {
			return validationStatusError(err)
		}
		if updateValidation != nil {
			return updateValidation(ctx, obj, old)
		}
		return nil
	}
	return s.GenericStorage.Update(ctx, name, objInfo, admissionCreate, admissionUpdate, forceAllowCreate, options)
}
