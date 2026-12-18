package completions

import (
	"context"
	"testing"

	"github.com/openai/openai-go"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
)

func truncatedToolCallResponse() *openai.ChatCompletion {
	return &openai.ChatCompletion{
		ID:    "cmpl-truncated",
		Model: "test-model",
		Choices: []openai.ChatCompletionChoice{
			{
				Message: openai.ChatCompletionMessage{
					Role: "assistant",
					ToolCalls: []openai.ChatCompletionMessageToolCall{
						{
							ID:   "call-1",
							Type: "function",
							Function: openai.ChatCompletionMessageToolCallFunction{
								Name:      "github-add-issue-comment",
								Arguments: `{"issue_number":8,"owner":"o","repo":"r"}`,
							},
						},
					},
				},
				FinishReason: finishReasonLength,
			},
		},
	}
}

func TestTruncatedToolCallsError(t *testing.T) {
	toolCall := openai.ChatCompletionMessageToolCall{
		ID:       "call-1",
		Function: openai.ChatCompletionMessageToolCallFunction{Name: "a", Arguments: "{}"},
	}

	t.Run("nil when finish reason is tool_calls", func(t *testing.T) {
		choice := openai.ChatCompletionChoice{
			Message:      openai.ChatCompletionMessage{ToolCalls: []openai.ChatCompletionMessageToolCall{toolCall}},
			FinishReason: "tool_calls",
		}
		require.NoError(t, truncatedToolCallsError(choice))
	})

	t.Run("nil when length cut off plain text", func(t *testing.T) {
		choice := openai.ChatCompletionChoice{
			Message:      openai.ChatCompletionMessage{Content: "partial"},
			FinishReason: finishReasonLength,
		}
		require.NoError(t, truncatedToolCallsError(choice))
	})

	t.Run("error when length cut off tool calls", func(t *testing.T) {
		second := toolCall
		second.Function.Name = "b"
		choice := openai.ChatCompletionChoice{
			Message:      openai.ChatCompletionMessage{ToolCalls: []openai.ChatCompletionMessageToolCall{toolCall, second}},
			FinishReason: finishReasonLength,
		}
		err := truncatedToolCallsError(choice)

		var truncated *TruncatedToolCallsError
		require.ErrorAs(t, err, &truncated)
		assert.Equal(t, []string{"a", "b"}, truncated.ToolNames)
		assert.Contains(t, err.Error(), "max_tokens")
	})
}

func TestAgentExecute_TruncatedToolCallIsNotGatedForApproval(t *testing.T) {
	agent := newTestAgent("truncation-agent", &mockChatProvider{response: truncatedToolCallResponse()})
	agent.approvalRequiredTools = map[string]*arkv1alpha1.ToolApprovalConfig{
		"github-add-issue-comment": {Required: true},
	}

	result, err := agent.Execute(context.Background(), NewUserMessage("post a comment"), nil, nil, nil, ExecuteOptions{})

	var approvalErr *ApprovalRequiredError
	require.NotErrorAs(t, err, &approvalErr)
	var truncated *TruncatedToolCallsError
	require.ErrorAs(t, err, &truncated)
	assert.Equal(t, []string{"github-add-issue-comment"}, truncated.ToolNames)
	assert.Nil(t, result)
}

func TestResumeFromApproval_TruncatedToolCallIsNotDispatched(t *testing.T) {
	agent := newTestAgent("resume-agent", &mockChatProvider{response: truncatedToolCallResponse()})
	toolCalls := []openai.ChatCompletionMessageToolCall{
		{ID: "call-0", Function: openai.ChatCompletionMessageToolCallFunction{Name: "deploy", Arguments: "{}"}},
	}
	approvedResults := []ToolResult{{ID: "call-0", Content: "deployed"}}
	mem := &stubMemory{getMessages: []Message{NewUserMessage("deploy it")}}

	result, err := agent.ResumeFromApproval(context.Background(), toolCalls, approvedResults, mem, nil, nil)

	var truncated *TruncatedToolCallsError
	require.ErrorAs(t, err, &truncated)
	require.NotNil(t, result)
	for _, msg := range result.Messages {
		if msg.OfAssistant != nil {
			for _, tc := range msg.OfAssistant.ToolCalls {
				assert.NotEqual(t, "github-add-issue-comment", tc.Function.Name)
			}
		}
	}
}
