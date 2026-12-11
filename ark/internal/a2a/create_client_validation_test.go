package a2a

import (
	"context"
	"testing"
)

func TestCreateA2AClientValidatesTheSendAddress(t *testing.T) {
	for _, address := range []string{"http://169.254.169.254/", "http://10.0.0.5:8080", "file:///etc/passwd"} {
		if _, err := CreateA2AClient(context.Background(), nil, address, nil, "default", "agent", nil); err == nil {
			t.Errorf("expected %s to be rejected", address)
		}
	}
	for _, address := range []string{"http://agent.default.svc.cluster.local:8000", "http://127.0.0.1:9000"} {
		if _, err := CreateA2AClient(context.Background(), nil, address, nil, "default", "agent", nil); err != nil {
			t.Errorf("expected %s to be allowed: %v", address, err)
		}
	}
}
