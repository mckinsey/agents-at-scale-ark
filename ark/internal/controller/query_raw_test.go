package controller

import (
	"fmt"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"trpc.group/trpc-go/trpc-a2a-go/protocol"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
)

func setStoreQueryRaw(t *testing.T, value bool) {
	t.Helper()
	previous := StoreQueryRaw
	StoreQueryRaw = value
	t.Cleanup(func() { StoreQueryRaw = previous })
}

func TestStoreQueryRawDefaultsToTrue(t *testing.T) {
	assert.True(t, StoreQueryRaw)
}

func TestNewDoneResponse_StoresEngineMessagesByDefault(t *testing.T) {
	target := arkv1alpha1.QueryTarget{Type: "agent", Name: "a"}
	meta := engineResponseMeta{MessagesRaw: `[{"role":"assistant","content":"hi"}]`, A2AContextID: "ctx", A2ATaskID: "task"}

	resp := newDoneResponse(target, "hi", meta)

	assert.Equal(t, `[{"role":"assistant","content":"hi"}]`, resp.Raw)
	assert.Equal(t, "hi", resp.Content)
	assert.Equal(t, statusDone, resp.Phase)
	assert.Equal(t, target, resp.Target)
	require.NotNil(t, resp.A2A)
	assert.Equal(t, "ctx", resp.A2A.ContextID)
	assert.Equal(t, "task", resp.A2A.TaskID)
}

func TestNewDoneResponse_FallsBackToAssistantMessage(t *testing.T) {
	resp := newDoneResponse(arkv1alpha1.QueryTarget{}, "hi", engineResponseMeta{})

	assert.Contains(t, resp.Raw, `"role":"assistant"`)
	assert.Contains(t, resp.Raw, `"content":"hi"`)
	assert.Nil(t, resp.A2A)
}

func TestNewDoneResponse_OmitsRawWhenStoreDisabled(t *testing.T) {
	setStoreQueryRaw(t, false)
	target := arkv1alpha1.QueryTarget{Type: "agent", Name: "a"}
	meta := engineResponseMeta{MessagesRaw: `[{"role":"assistant","content":"hi"}]`, A2AContextID: "ctx", A2ATaskID: "task"}

	resp := newDoneResponse(target, "hi", meta)

	assert.Empty(t, resp.Raw)
	assert.Equal(t, "hi", resp.Content)
	assert.Equal(t, statusDone, resp.Phase)
	assert.Equal(t, target, resp.Target)
	require.NotNil(t, resp.A2A)
	assert.Equal(t, "ctx", resp.A2A.ContextID)
	assert.Equal(t, "task", resp.A2A.TaskID)
}

func TestNewInputRequiredResponse_StoresEmptyObjectByDefault(t *testing.T) {
	task := &protocol.Task{ID: "t-1", ContextID: "c-1"}

	resp := newInputRequiredResponse(arkv1alpha1.QueryTarget{Name: "a"}, "approve?", task)

	assert.Equal(t, "{}", resp.Raw)
	assert.Equal(t, statusInputRequired, resp.Phase)
	assert.Equal(t, "approve?", resp.Content)
	require.NotNil(t, resp.A2A)
	assert.Equal(t, "c-1", resp.A2A.ContextID)
	assert.Equal(t, "t-1", resp.A2A.TaskID)
}

func TestNewInputRequiredResponse_OmitsRawWhenStoreDisabled(t *testing.T) {
	setStoreQueryRaw(t, false)
	task := &protocol.Task{ID: "t-1", ContextID: "c-1"}

	resp := newInputRequiredResponse(arkv1alpha1.QueryTarget{Name: "a"}, "approve?", task)

	assert.Empty(t, resp.Raw)
	assert.Equal(t, statusInputRequired, resp.Phase)
	require.NotNil(t, resp.A2A)
	assert.Equal(t, "t-1", resp.A2A.TaskID)
}

func TestCreateErrorResponse_OmitsRawWhenStoreDisabled(t *testing.T) {
	setStoreQueryRaw(t, false)
	target := arkv1alpha1.QueryTarget{Type: "agent", Name: "a"}

	resp := createErrorResponse(target, fmt.Errorf("boom"))

	assert.Empty(t, resp.Raw)
	assert.Equal(t, "boom", resp.Content)
	assert.Equal(t, statusError, resp.Phase)
	assert.Equal(t, target, resp.Target)
}
