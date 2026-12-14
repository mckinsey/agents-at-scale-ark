package controller

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	apierrors "k8s.io/apimachinery/pkg/api/errors"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
)

func TestFitResponseToStatusLimitLeavesSmallResponses(t *testing.T) {
	response := &arkv1alpha1.Response{Content: "hello", Raw: `[{"role":"assistant","content":"hello"}]`}
	original := *response

	size, truncated := fitResponseToStatusLimit(response, 1024)

	assert.False(t, truncated)
	assert.Equal(t, len(original.Content), size)
	assert.Equal(t, original, *response)
}

func TestFitResponseToStatusLimitTruncatesLargeResponses(t *testing.T) {
	content := strings.Repeat("x", 4000)
	response := &arkv1alpha1.Response{
		Content: content,
		Raw:     `[{"role":"tool","content":"` + content + `"},{"role":"assistant","content":"` + content + `"}]`,
		Phase:   statusDone,
	}
	originalSize := len(response.Content) + len(response.Raw)

	size, truncated := fitResponseToStatusLimit(response, 1000)

	require.True(t, truncated)
	assert.Equal(t, len(content), size, "reports the answer's own size, not content plus raw")
	assert.True(t, strings.HasPrefix(response.Content, strings.Repeat("x", 500)))
	assert.Contains(t, response.Content, "only the first 500 of 4000 bytes")
	assert.Less(t, len(response.Content)+len(response.Raw), originalSize)
	assert.Equal(t, statusDone, response.Phase, "truncation must not change the outcome")

	var raw []map[string]string
	require.NoError(t, json.Unmarshal([]byte(response.Raw), &raw), "raw must stay valid JSON")
	require.Len(t, raw, 1)
	assert.Equal(t, "assistant", raw[0]["role"])
	assert.Equal(t, response.Content, raw[0]["content"])
}

func TestFitResponseToStatusLimitHandlesNil(t *testing.T) {
	size, truncated := fitResponseToStatusLimit(nil, 10)

	assert.False(t, truncated)
	assert.Zero(t, size)
}

func TestTruncateUTF8KeepsRunesWhole(t *testing.T) {
	s := strings.Repeat("é", 10)

	for limit := 0; limit <= len(s); limit++ {
		got := truncateUTF8(s, limit)
		assert.True(t, utf8.ValidString(got), "limit %d produced invalid UTF-8", limit)
		assert.LessOrEqual(t, len(got), limit)
	}
}

func TestIsStatusTooLargeErr(t *testing.T) {
	assert.True(t, isStatusTooLargeErr(apierrors.NewRequestEntityTooLargeError("limit is 3145728")))
	assert.True(t, isStatusTooLargeErr(apierrors.NewInternalError(errors.New("etcdserver: request is too large"))))
	assert.False(t, isStatusTooLargeErr(apierrors.NewInternalError(errors.New("connection refused"))))
	assert.False(t, isStatusTooLargeErr(nil))
}

func TestTooLargeStatusErrorsAreNotRetried(t *testing.T) {
	assert.False(t, isRetriableStatusUpdateErr(apierrors.NewInternalError(errors.New("etcdserver: request is too large"))))
	assert.True(t, isRetriableStatusUpdateErr(apierrors.NewInternalError(errors.New("connection refused"))))
}
