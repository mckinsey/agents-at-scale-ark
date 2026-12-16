package completions

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func getStatus(client *http.Client, url string) (int, error) {
	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, url, nil)
	if err != nil {
		return 0, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return 0, err
	}
	defer func() { _ = resp.Body.Close() }()
	return resp.StatusCode, nil
}

func TestModelTransportBlocksMetadataDial(t *testing.T) {
	_, err := getStatus(&http.Client{Transport: newModelTransport()}, "http://169.254.169.254/latest/meta-data/")

	require.Error(t, err)
	assert.Contains(t, err.Error(), "metadata/link-local IP range is not allowed")
}

func TestModelTransportAllowsLoopback(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	status, err := getStatus(&http.Client{Transport: newModelTransport()}, server.URL)

	require.NoError(t, err)
	assert.Equal(t, http.StatusOK, status)
}

func TestModelProviderClientsUseTheGuardedTransport(t *testing.T) {
	op := &OpenAIProvider{}
	op.initClients()
	ap := &AzureProvider{}
	ap.initClients()

	for name, client := range map[string]*http.Client{
		"openai probe": op.probeClient, "azure probe": ap.probeClient,
		"openai": op.httpClient, "azure": ap.httpClient, "anthropic": anthropicHTTPClient,
	} {
		_, err := getStatus(client, "http://169.254.169.254/")
		require.Error(t, err, name)
		assert.Contains(t, err.Error(), "metadata/link-local IP range is not allowed", name)
	}
}
