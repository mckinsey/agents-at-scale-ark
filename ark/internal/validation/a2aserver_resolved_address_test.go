package validation

import (
	"context"
	"testing"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	arkv1prealpha1 "mckinsey.com/ark/api/v1prealpha1"
)

func a2aServerWithAddress(address arkv1prealpha1.ValueSource) *arkv1prealpha1.A2AServer {
	return &arkv1prealpha1.A2AServer{
		ObjectMeta: metav1.ObjectMeta{Name: "agent", Namespace: "default"},
		Spec:       arkv1prealpha1.A2AServerSpec{Address: address},
	}
}

func TestValidateA2AServerChecksResolvedValueFromAddress(t *testing.T) {
	lookup := newMockLookup()
	lookup.addSecret("default", "metadata-address", map[string][]byte{"url": []byte("http://169.254.169.254/latest/meta-data/")})
	lookup.addSecret("default", "good-address", map[string][]byte{"url": []byte("http://agent.default.svc.cluster.local:8000")})
	v := NewValidator(lookup)
	secretRef := func(name string) arkv1prealpha1.ValueSource {
		return arkv1prealpha1.ValueSource{ValueFrom: &arkv1prealpha1.ValueFromSource{
			SecretKeyRef: &corev1.SecretKeySelector{LocalObjectReference: corev1.LocalObjectReference{Name: name}, Key: "url"},
		}}
	}

	if _, err := v.Validate(context.Background(), a2aServerWithAddress(secretRef("metadata-address"))); err == nil {
		t.Error("expected a secret-sourced metadata address to be rejected")
	}
	if _, err := v.Validate(context.Background(), a2aServerWithAddress(secretRef("good-address"))); err != nil {
		t.Errorf("expected a secret-sourced service address to be allowed: %v", err)
	}
	serviceRef := arkv1prealpha1.ValueSource{ValueFrom: &arkv1prealpha1.ValueFromSource{
		ServiceRef: &arkv1prealpha1.ServiceReference{Name: "agent", Port: "http"},
	}}
	if _, err := v.Validate(context.Background(), a2aServerWithAddress(serviceRef)); err != nil {
		t.Errorf("expected a serviceRef address to be allowed: %v", err)
	}
}
