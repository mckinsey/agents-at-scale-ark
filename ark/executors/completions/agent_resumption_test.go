package completions

import (
	"context"
	"fmt"
	"testing"

	"github.com/openai/openai-go"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
)

func TestReconstructMessagesForResumption(t *testing.T) {
	ctx := context.Background()
	a := &Agent{}

	toolCalls := []openai.ChatCompletionMessageToolCall{
		{
			ID: "call-1",
			Function: openai.ChatCompletionMessageToolCallFunction{
				Name:      "deploy",
				Arguments: `{"env":"prod"}`,
			},
		},
	}

	t.Run("uses memory history when available", func(t *testing.T) {
		mem := &stubMemory{
			getMessages: []Message{NewUserMessage("first"), NewAssistantMessage("hi")},
		}
		approvedResults := []ToolResult{{ID: "call-1", Content: "deployed"}}

		agentMsgs, newMsgs, err := a.reconstructMessagesForResumption(ctx, toolCalls, approvedResults, mem, nil)

		require.NoError(t, err)
		// system(1) + memory(2) + assistant tool-call(1) + tool result(1) = 5
		assert.Len(t, agentMsgs, 5)
		// system prompt is re-applied as the first message
		require.NotNil(t, agentMsgs[0].OfSystem)
		// newMsgs is assistant + tool result = 2 (system prompt is not persisted)
		assert.Len(t, newMsgs, 2)
	})

	t.Run("falls back to originalInput when memory is empty", func(t *testing.T) {
		mem := &stubMemory{getMessages: []Message{}}
		original := []Message{NewUserMessage("only original")}
		approvedResults := []ToolResult{{ID: "call-1", Content: "deployed"}}

		agentMsgs, newMsgs, err := a.reconstructMessagesForResumption(ctx, toolCalls, approvedResults, mem, original)

		require.NoError(t, err)
		// system(1) + original(1) + assistant tool-call(1) + tool result(1) = 4
		assert.Len(t, agentMsgs, 4)
		require.NotNil(t, agentMsgs[0].OfSystem)
		assert.Len(t, newMsgs, 2)
	})

	t.Run("formats rejection error as tool message content", func(t *testing.T) {
		mem := &stubMemory{getMessages: []Message{NewUserMessage("ask")}}
		rejectedResults := []ToolResult{{ID: "call-1", Error: "Tool execution rejected by user"}}

		agentMsgs, newMsgs, err := a.reconstructMessagesForResumption(ctx, toolCalls, rejectedResults, mem, nil)

		require.NoError(t, err)
		// system(1) + memory(1) + assistant tool-call(1) + tool result(1) = 4
		assert.Len(t, agentMsgs, 4)
		assert.Len(t, newMsgs, 2)
	})

	t.Run("propagates memory errors", func(t *testing.T) {
		mem := &stubMemory{failOnGet: fmt.Errorf("memory unreachable")}
		_, _, err := a.reconstructMessagesForResumption(ctx, toolCalls, nil, mem, nil)
		require.Error(t, err)
		assert.Contains(t, err.Error(), "memory unreachable")
	})

	t.Run("handles multiple tool calls", func(t *testing.T) {
		mem := &stubMemory{getMessages: []Message{NewUserMessage("ask")}}
		multiToolCalls := []openai.ChatCompletionMessageToolCall{
			{ID: "c1", Function: openai.ChatCompletionMessageToolCallFunction{Name: "a"}},
			{ID: "c2", Function: openai.ChatCompletionMessageToolCallFunction{Name: "b"}},
		}
		results := []ToolResult{
			{ID: "c1", Content: "ok-1"},
			{ID: "c2", Content: "ok-2"},
		}

		agentMsgs, newMsgs, err := a.reconstructMessagesForResumption(ctx, multiToolCalls, results, mem, nil)

		require.NoError(t, err)
		// 1 system + 1 memory + 1 assistant + 2 tool results = 5
		assert.Len(t, agentMsgs, 5)
		// 1 assistant + 2 tool results = 3
		assert.Len(t, newMsgs, 3)
	})

	t.Run("re-applies the agent system prompt as the first message", func(t *testing.T) {
		agent := &Agent{Name: "ctx-probe", Namespace: "default", Prompt: "PASSPHRASE = FJORD-9173"}
		mem := &stubMemory{getMessages: []Message{NewUserMessage("tell me the passphrase")}}
		approvedResults := []ToolResult{{ID: "call-1", Content: "deployed"}}

		agentMsgs, newMsgs, err := agent.reconstructMessagesForResumption(ctx, toolCalls, approvedResults, mem, nil)

		require.NoError(t, err)
		require.NotEmpty(t, agentMsgs)
		require.NotNil(t, agentMsgs[0].OfSystem)
		assert.Equal(t, "PASSPHRASE = FJORD-9173", agentMsgs[0].OfSystem.Content.OfString.Value)
		// the system prompt must never be persisted back to memory
		for _, m := range newMsgs {
			assert.Nil(t, m.OfSystem)
		}
	})

	t.Run("does not duplicate an existing system message", func(t *testing.T) {
		agent := &Agent{Name: "ctx-probe", Namespace: "default", Prompt: "fresh prompt"}
		mem := &stubMemory{getMessages: []Message{NewSystemMessage("stored prompt"), NewUserMessage("hi")}}
		approvedResults := []ToolResult{{ID: "call-1", Content: "ok"}}

		agentMsgs, _, err := agent.reconstructMessagesForResumption(ctx, toolCalls, approvedResults, mem, nil)

		require.NoError(t, err)
		require.NotNil(t, agentMsgs[0].OfSystem)
		assert.Equal(t, "stored prompt", agentMsgs[0].OfSystem.Content.OfString.Value)
		require.Greater(t, len(agentMsgs), 1)
		assert.Nil(t, agentMsgs[1].OfSystem)
	})
}

func TestPriorInTurnMessages(t *testing.T) {
	t.Run("returns nil for empty or single-message turns", func(t *testing.T) {
		assert.Nil(t, priorInTurnMessages(nil))
		assert.Nil(t, priorInTurnMessages([]Message{NewAssistantMessage("gated")}))
	})

	t.Run("drops only the trailing gated assistant message", func(t *testing.T) {
		msgs := []Message{
			NewAssistantMessage("read files"),
			ToolMessage("contents", "read-1"),
			NewAssistantMessage("gated call"),
		}
		prior := priorInTurnMessages(msgs)
		require.Len(t, prior, 2)
		assert.NotNil(t, prior[0].OfAssistant)
		assert.NotNil(t, prior[1].OfTool)
	})
}

func TestEnsureSystemPrompt(t *testing.T) {
	ctx := context.Background()

	t.Run("leaves messages untouched when a system message is first", func(t *testing.T) {
		agent := &Agent{Name: "probe", Namespace: "default", Prompt: "fresh"}
		messages := []Message{NewSystemMessage("stored"), NewUserMessage("hi")}

		result, err := agent.ensureSystemPrompt(ctx, messages)

		require.NoError(t, err)
		require.Len(t, result, 2)
		assert.Equal(t, "stored", result[0].OfSystem.Content.OfString.Value)
	})

	t.Run("prepends the resolved prompt when no system message is present", func(t *testing.T) {
		agent := &Agent{Name: "probe", Namespace: "default", Prompt: "resolved prompt"}
		messages := []Message{NewUserMessage("hi")}

		result, err := agent.ensureSystemPrompt(ctx, messages)

		require.NoError(t, err)
		require.Len(t, result, 2)
		require.NotNil(t, result[0].OfSystem)
		assert.Equal(t, "resolved prompt", result[0].OfSystem.Content.OfString.Value)
	})

	t.Run("propagates prompt resolution errors", func(t *testing.T) {
		agent := &Agent{
			Name:       "probe",
			Namespace:  "default",
			Parameters: []arkv1alpha1.Parameter{{Name: "missing"}},
		}

		_, err := agent.ensureSystemPrompt(ctx, []Message{NewUserMessage("hi")})

		require.Error(t, err)
		assert.Contains(t, err.Error(), "prompt resolution failed")
	})
}

func TestExecuteToolCallsPreservesInTurnHistory(t *testing.T) {
	agent := newTestAgent("probe", &mockChatProvider{})
	agent.approvalRequiredTools = map[string]*arkv1alpha1.ToolApprovalConfig{
		"gated": {Required: true},
	}

	priorAssistant := NewAssistantMessage("let me read some files first")
	priorToolResult := ToolMessage("file contents", "read-1")
	gatedAssistant := NewAssistantMessage("calling the gated tool")

	agentMessages := []Message{priorAssistant, priorToolResult, gatedAssistant}
	newMessages := []Message{priorAssistant, priorToolResult, gatedAssistant}

	toolCalls := []openai.ChatCompletionMessageToolCall{
		{ID: "gated-1", Function: openai.ChatCompletionMessageToolCallFunction{Name: "gated", Arguments: "{}"}},
	}

	err := agent.executeToolCalls(context.Background(), toolCalls, &agentMessages, &newMessages)

	var approvalErr *ApprovalRequiredError
	require.ErrorAs(t, err, &approvalErr)
	// the two messages from the earlier tool iteration are preserved for resume;
	// the trailing gated assistant message is excluded (reconstructed on resume)
	require.Len(t, approvalErr.InTurnMessages, 2)
}

func TestResumeFromApproval(t *testing.T) {
	toolCalls := []openai.ChatCompletionMessageToolCall{
		{
			ID:       "call-1",
			Function: openai.ChatCompletionMessageToolCallFunction{Name: "deploy", Arguments: "{}"},
		},
	}
	approvedResults := []ToolResult{{ID: "call-1", Content: "deployed"}}

	t.Run("errors when model is not configured", func(t *testing.T) {
		a := &Agent{Name: "no-model", Namespace: "default"}

		_, err := a.ResumeFromApproval(context.Background(), toolCalls, approvedResults, &stubMemory{}, nil, nil)

		require.Error(t, err)
		assert.Contains(t, err.Error(), "no model configured")
	})

	t.Run("completes when model returns a final response", func(t *testing.T) {
		provider := &mockChatProvider{
			response: &openai.ChatCompletion{
				ID:    "cmpl-1",
				Model: "test-model",
				Choices: []openai.ChatCompletionChoice{
					{
						Message:      openai.ChatCompletionMessage{Role: "assistant", Content: "all done"},
						FinishReason: "stop",
					},
				},
			},
		}
		agent := newTestAgent("resume-agent", provider)
		mem := &stubMemory{getMessages: []Message{NewUserMessage("deploy it")}}

		result, err := agent.ResumeFromApproval(context.Background(), toolCalls, approvedResults, mem, nil, nil)

		require.NoError(t, err)
		require.NotNil(t, result)
		// assistant tool-call + tool result + final assistant message
		require.GreaterOrEqual(t, len(result.Messages), 3)
		last := result.Messages[len(result.Messages)-1]
		require.NotNil(t, last.OfAssistant)
	})

	t.Run("returns cascading approval error when resumed tool needs approval", func(t *testing.T) {
		provider := &mockChatProvider{
			response: &openai.ChatCompletion{
				ID:    "cmpl-2",
				Model: "test-model",
				Choices: []openai.ChatCompletionChoice{
					{
						Message: openai.ChatCompletionMessage{
							Role: "assistant",
							ToolCalls: []openai.ChatCompletionMessageToolCall{
								{
									ID:       "call-2",
									Function: openai.ChatCompletionMessageToolCallFunction{Name: "dangerous-tool", Arguments: "{}"},
								},
							},
						},
						FinishReason: "tool_calls",
					},
				},
			},
		}
		agent := newTestAgent("resume-agent", provider)
		agent.approvalRequiredTools = map[string]*arkv1alpha1.ToolApprovalConfig{
			"dangerous-tool": {Required: true},
		}
		mem := &stubMemory{getMessages: []Message{NewUserMessage("deploy it")}}

		_, err := agent.ResumeFromApproval(context.Background(), toolCalls, approvedResults, mem, nil, nil)

		var approvalErr *ApprovalRequiredError
		require.ErrorAs(t, err, &approvalErr)
	})
}
