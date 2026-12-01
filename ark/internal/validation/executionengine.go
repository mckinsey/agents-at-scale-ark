package validation

import (
	"context"
	"fmt"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
	arkv1prealpha1 "mckinsey.com/ark/api/v1prealpha1"
	"mckinsey.com/ark/internal/modelurl"
)

func (v *Validator) ValidateExecutionEngine(ctx context.Context, ee *arkv1prealpha1.ExecutionEngine) ([]string, error) {
	converted := convertV1PreAlpha1ValueSource(ee.Spec.Address)
	resolvedAddress, err := v.ResolveValueSource(ctx, converted, ee.GetNamespace())
	if err != nil {
		return nil, fmt.Errorf("failed to resolve Address: %w", err)
	}
	if err := modelurl.ValidateServiceURL(resolvedAddress); err != nil {
		return nil, fmt.Errorf("invalid address: %w", err)
	}

	return nil, nil
}

func convertV1PreAlpha1ValueSource(vs arkv1prealpha1.ValueSource) arkv1alpha1.ValueSource {
	out := arkv1alpha1.ValueSource{Value: vs.Value}
	if vs.ValueFrom == nil {
		return out
	}
	out.ValueFrom = &arkv1alpha1.ValueFromSource{
		SecretKeyRef:    vs.ValueFrom.SecretKeyRef,
		ConfigMapKeyRef: vs.ValueFrom.ConfigMapKeyRef,
	}
	if vs.ValueFrom.ServiceRef != nil {
		out.ValueFrom.ServiceRef = &arkv1alpha1.ServiceReference{
			Name:      vs.ValueFrom.ServiceRef.Name,
			Namespace: vs.ValueFrom.ServiceRef.Namespace,
			Port:      vs.ValueFrom.ServiceRef.Port,
			Path:      vs.ValueFrom.ServiceRef.Path,
		}
	}
	return out
}
