package completions

import (
	"context"
	"strings"
	"testing"

	"github.com/openai/openai-go"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
)

func TestHTTPExecutor_resolveRequestBody_EmptyBody(t *testing.T) {
	h := &HTTPExecutor{}
	spec := &arkv1alpha1.HTTPSpec{Body: ""}
	body, err := h.resolveRequestBody(context.Background(), spec, "POST", "default", nil)
	require.NoError(t, err)
	assert.Nil(t, body)
}

func TestHTTPExecutor_resolveRequestBody_GetMethod(t *testing.T) {
	h := &HTTPExecutor{}
	spec := &arkv1alpha1.HTTPSpec{Body: "some-template"}
	body, err := h.resolveRequestBody(context.Background(), spec, "GET", "default", nil)
	require.NoError(t, err)
	assert.Nil(t, body)
}

func TestHTTPExecutor_resolveRequestBody_DeleteMethod(t *testing.T) {
	h := &HTTPExecutor{}
	spec := &arkv1alpha1.HTTPSpec{Body: "some-template"}
	body, err := h.resolveRequestBody(context.Background(), spec, "DELETE", "default", nil)
	require.NoError(t, err)
	assert.Nil(t, body)
}

func TestHTTPExecutor_Execute_RejectsBlockedURL(t *testing.T) {
	for _, u := range []string{
		"http://169.254.169.254/latest/meta-data/",
		"http://127.0.0.1/",
		"http://10.0.0.1/",
	} {
		scheme := runtime.NewScheme()
		require.NoError(t, arkv1alpha1.AddToScheme(scheme))
		tool := &arkv1alpha1.Tool{
			ObjectMeta: metav1.ObjectMeta{Name: "blocked", Namespace: "default"},
			Spec: arkv1alpha1.ToolSpec{
				Type: ToolTypeHTTP,
				HTTP: &arkv1alpha1.HTTPSpec{URL: u, Method: "GET"},
			},
		}
		h := &HTTPExecutor{
			ToolName:      "blocked",
			ToolNamespace: "default",
			K8sClient:     fake.NewClientBuilder().WithScheme(scheme).WithObjects(tool).Build(),
		}
		result, err := h.Execute(context.Background(), ToolCall{
			ID:       "1",
			Type:     "function",
			Function: openai.ChatCompletionMessageToolCallFunction{Name: "blocked"},
		})
		require.Error(t, err)
		assert.Contains(t, strings.ToLower(result.Error), "not allowed")
	}
}
