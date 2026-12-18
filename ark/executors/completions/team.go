package completions

import (
	"context"
	"fmt"
	"slices"

	"github.com/openai/openai-go"
	"k8s.io/apimachinery/pkg/types"
	"sigs.k8s.io/controller-runtime/pkg/client"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
	"mckinsey.com/ark/internal/eventing"
	"mckinsey.com/ark/internal/telemetry"
)

// SelectorAgentInterface defines the interface for selector agents (used for testing)
type SelectorAgentInterface interface {
	Execute(ctx context.Context, userInput Message, history []Message, memory MemoryInterface, eventStream EventStreamInterface, opts ExecuteOptions) (*ExecutionResult, error)
	FullName() string
	GetToolRegistry() *ToolRegistry
	GetExecutionEngine() *arkv1alpha1.ExecutionEngineRef
}

type Team struct {
	Name              string
	Members           []TeamMember
	Strategy          string
	Description       string
	Loops             bool
	MaxTurns          *int
	Selector          *arkv1alpha1.TeamSelectorSpec
	Graph             *arkv1alpha1.TeamGraphSpec
	telemetryRecorder telemetry.TeamRecorder
	eventingRecorder  eventing.TeamRecorder
	telemetry         telemetry.Provider
	eventing          eventing.Provider
	Client            client.Client
	Namespace         string
	memory            MemoryInterface
	eventStream       EventStreamInterface
	// selectorAgent is a cached selector agent instance (lazily loaded on first use)
	// Can be pre-set for testing to inject mock implementations
	selectorAgent SelectorAgentInterface
	stop          *TeamStop
}

const (
	TeamStopFinished         = "Finished"
	TeamStopMaxTurnsReached  = "MaxTurnsReached"
	TeamStopInvalidSelection = "InvalidSelection"
	TeamStopNoSelection      = "NoSelection"
)

type TeamStop struct {
	Reason  string
	Message string
}

const teamStopMessageMaxRunes = 512

func truncateTeamStopMessage(message string) string {
	runes := []rune(message)
	if len(runes) <= teamStopMessageMaxRunes {
		return message
	}
	return string(runes[:teamStopMessageMaxRunes]) + "…"
}

func (t *Team) stopWith(reason, message string) {
	t.stop = &TeamStop{Reason: reason, Message: message}
}

// FullName returns the namespace/name format for the team
func (t *Team) FullName() string {
	return t.Namespace + "/" + t.Name
}

func (t *Team) Close() {
	for _, member := range t.Members {
		switch m := member.(type) {
		case *Agent:
			m.Close()
		case *Team:
			m.Close()
		}
	}
}

func (t *Team) Execute(ctx context.Context, userInput Message, history []Message, memory MemoryInterface, eventStream EventStreamInterface, _ ExecuteOptions) (*ExecutionResult, error) {
	if len(t.Members) == 0 {
		return nil, fmt.Errorf("team %s has no members configured", t.FullName())
	}

	// Store memory and streaming parameters for member execution
	t.memory = memory
	t.eventStream = eventStream
	t.stop = nil

	var execFunc func(context.Context, Message, []Message) ([]Message, error)
	switch t.Strategy {
	case "sequential":
		execFunc = t.executeSequential
	case "selector":
		execFunc = t.executeSelector
	default:
		return nil, fmt.Errorf("unsupported strategy %s for team %s", t.Strategy, t.FullName())
	}

	messages, err := t.executeWithTracking(execFunc, ctx, userInput, history)
	if err == nil && t.stop == nil {
		t.stopWith(TeamStopFinished, "The team finished its conversation")
	}
	return &ExecutionResult{Messages: messages, TeamStop: t.stop}, err
}

func (t *Team) executeSequential(ctx context.Context, userInput Message, history []Message) ([]Message, error) {
	loops := t.Loops

	if loops {
		return t.executeSequentialWithLoops(ctx, userInput, history)
	}

	var newMessages []Message

	for i, member := range t.Members {
		if ctx.Err() != nil {
			return newMessages, ctx.Err()
		}

		turnCtx, turnSpan := t.telemetryRecorder.StartTurn(ctx, i, member.GetName(), member.GetType())

		operationData := map[string]string{
			"teamName": t.Name,
			"strategy": t.Strategy,
			"turn":     fmt.Sprintf("%d", i),
		}
		turnCtx = t.eventingRecorder.Start(turnCtx, "TeamTurn", fmt.Sprintf("Executing turn %d for team %s", i, t.Name), operationData)

		memberHistory := teamMemberHistory(history, userInput, newMessages, i)
		signal, err := t.executeMemberAndAccumulate(turnCtx, member, memberTurnInput(userInput, member, i), &memberHistory, &newMessages, i)

		if len(newMessages) > 0 {
			t.telemetryRecorder.RecordTurnOutput(turnSpan, ExtractLastAssistantMessageContent(newMessages), len(newMessages))
		}

		if err != nil {
			t.telemetryRecorder.RecordError(turnSpan, err)
			turnSpan.End()
			t.eventingRecorder.Fail(turnCtx, "TeamTurn", fmt.Sprintf("Team turn failed: %v", err), err, operationData)
			return newMessages, err
		}

		t.telemetryRecorder.RecordSuccess(turnSpan)
		turnSpan.End()
		t.eventingRecorder.Complete(turnCtx, "TeamTurn", fmt.Sprintf("Team turn %d completed successfully", i), operationData)

		if _, ok := signal.(*TerminateSignal); ok {
			return newMessages, nil
		}
	}

	return newMessages, nil
}

func (t *Team) executeSequentialWithLoops(ctx context.Context, userInput Message, history []Message) ([]Message, error) {
	var newMessages []Message

	messageCount := 0
	memberIndex := 0

	for {
		if ctx.Err() != nil {
			return newMessages, ctx.Err()
		}

		if t.MaxTurns != nil && messageCount >= *t.MaxTurns {
			maxTurnsContent := fmt.Sprintf("Team conversation reached maximum turns limit (%d)", *t.MaxTurns)
			newMessages = append(newMessages, NewSystemMessage(maxTurnsContent))
			t.stopWith(TeamStopMaxTurnsReached, maxTurnsContent)
			return newMessages, nil
		}

		member := t.Members[memberIndex]

		turnCtx, turnSpan := t.telemetryRecorder.StartTurn(ctx, messageCount, member.GetName(), member.GetType())

		operationData := map[string]string{
			"teamName": t.Name,
			"strategy": t.Strategy,
			"turn":     fmt.Sprintf("%d", messageCount),
		}
		turnCtx = t.eventingRecorder.Start(turnCtx, "TeamTurn", fmt.Sprintf("Executing turn %d for team %s", messageCount, t.Name), operationData)

		memberHistory := teamMemberHistory(history, userInput, newMessages, messageCount)
		signal, err := t.executeMemberAndAccumulate(turnCtx, member, memberTurnInput(userInput, member, messageCount), &memberHistory, &newMessages, messageCount)

		if len(newMessages) > 0 {
			t.telemetryRecorder.RecordTurnOutput(turnSpan, ExtractLastAssistantMessageContent(newMessages), len(newMessages))
		}

		if err != nil {
			t.telemetryRecorder.RecordError(turnSpan, err)
			turnSpan.End()
			t.eventingRecorder.Fail(turnCtx, "TeamTurn", fmt.Sprintf("Team turn failed: %v", err), err, operationData)
			return newMessages, fmt.Errorf("agent %s failed in team %s: %w", member.GetName(), t.FullName(), err)
		}

		t.telemetryRecorder.RecordSuccess(turnSpan)
		turnSpan.End()
		t.eventingRecorder.Complete(turnCtx, "TeamTurn", fmt.Sprintf("Team turn %d completed successfully", messageCount), operationData)

		if _, ok := signal.(*TerminateSignal); ok {
			return newMessages, nil
		}

		messageCount++
		memberIndex = (memberIndex + 1) % len(t.Members)
	}
}

func (t *Team) GetName() string {
	return t.Name
}

func (t *Team) GetType() string {
	return string(teamKey)
}

func (t *Team) GetDescription() string {
	return t.Description
}

func MakeTeam(ctx context.Context, k8sClient client.Client, crd *arkv1alpha1.Team, telemetryProvider telemetry.Provider, eventingProvider eventing.Provider) (*Team, error) {
	members, err := loadTeamMembers(ctx, k8sClient, crd, telemetryProvider, eventingProvider)
	if err != nil {
		return nil, err
	}

	loops := crd.Spec.Loops != nil && *crd.Spec.Loops
	return &Team{
		Name:              crd.Name,
		Members:           members,
		Strategy:          crd.Spec.Strategy,
		Description:       crd.Spec.Description,
		Loops:             loops,
		MaxTurns:          crd.Spec.MaxTurns,
		Selector:          crd.Spec.Selector,
		Graph:             crd.Spec.Graph,
		telemetryRecorder: telemetryProvider.TeamRecorder(),
		eventingRecorder:  eventingProvider.TeamRecorder(),
		telemetry:         telemetryProvider,
		eventing:          eventingProvider,
		Client:            k8sClient,
		Namespace:         crd.Namespace,
	}, nil
}

func loadTeamMembers(ctx context.Context, k8sClient client.Client, crd *arkv1alpha1.Team, telemetryProvider telemetry.Provider, eventingProvider eventing.Provider) ([]TeamMember, error) {
	members := make([]TeamMember, 0, len(crd.Spec.Members))

	for _, memberSpec := range crd.Spec.Members {
		member, err := loadTeamMember(ctx, k8sClient, memberSpec, crd.Namespace, crd.Name, telemetryProvider, eventingProvider)
		if err != nil {
			return nil, err
		}
		members = append(members, member)
	}

	return members, nil
}

func (t *Team) executeWithTracking(execFunc func(context.Context, Message, []Message) ([]Message, error), ctx context.Context, userInput Message, history []Message) ([]Message, error) {
	maxTurns := 0
	if t.MaxTurns != nil {
		maxTurns = *t.MaxTurns
	}

	teamctx, span := t.telemetryRecorder.StartTeamExecution(ctx, t.Name, t.Namespace, t.Strategy, len(t.Members), maxTurns)
	defer span.End()

	teamctx = t.eventingRecorder.StartTokenCollection(teamctx)
	operationData := map[string]string{
		"teamName":    t.Name,
		"strategy":    t.Strategy,
		"memberCount": fmt.Sprintf("%d", len(t.Members)),
	}
	teamctx = t.eventingRecorder.Start(teamctx, "TeamExecution", fmt.Sprintf("Executing team %s", t.FullName()), operationData)

	result, err := execFunc(teamctx, userInput, history)
	if err != nil {
		t.telemetryRecorder.RecordError(span, err)
		t.eventingRecorder.Fail(teamctx, "TeamExecution", fmt.Sprintf("Team execution failed: %v", err), err, operationData)
		return result, err
	}

	t.telemetryRecorder.RecordSuccess(span)
	usage := t.eventingRecorder.GetTokenSummary(teamctx)
	operationData["promptTokens"] = fmt.Sprintf("%d", usage.PromptTokens)
	operationData["completionTokens"] = fmt.Sprintf("%d", usage.CompletionTokens)
	operationData["totalTokens"] = fmt.Sprintf("%d", usage.TotalTokens)
	t.eventingRecorder.Complete(teamctx, "TeamExecution", "Team execution completed successfully", operationData)

	t.telemetryRecorder.RecordTokenUsage(span, usage.PromptTokens, usage.CompletionTokens, usage.TotalTokens)
	t.eventingRecorder.AddTokenUsage(ctx, usage)
	return result, err
}

func (t *Team) executeMemberAndAccumulate(ctx context.Context, member TeamMember, userInput Message, messages, newMessages *[]Message, turn int) (Signal, error) {
	ctx = WithExecutionMetadata(ctx, map[string]interface{}{
		"team":  t.Name,
		"agent": member.GetName(),
	})

	operationData := map[string]string{
		"memberType": member.GetType(),
		"memberName": member.GetName(),
		"strategy":   t.Strategy,
		"teamName":   t.Name,
		"turn":       fmt.Sprintf("%d", turn),
	}
	ctx = t.eventingRecorder.Start(ctx, "TeamMember", fmt.Sprintf("Executing member %s in team %s", member.GetName(), t.Name), operationData)

	result, err := member.Execute(ctx, userInput, *messages, t.memory, t.eventStream, ExecuteOptions{})
	if err != nil {
		if result != nil {
			messagesWithName := addAgentNameToMessages(result.Messages, member.GetName())
			*messages = append(*messages, messagesWithName...)
			*newMessages = append(*newMessages, messagesWithName...)
		}
		t.eventingRecorder.Fail(ctx, "TeamMember", fmt.Sprintf("Team member execution failed: %v", err), err, operationData)
		return nil, err
	}

	messagesWithName := addAgentNameToMessages(result.Messages, member.GetName())
	*messages = append(*messages, messagesWithName...)
	*newMessages = append(*newMessages, messagesWithName...)
	t.eventingRecorder.Complete(ctx, "TeamMember", "Team member execution completed successfully", operationData)
	return result.Signal, nil
}

func loadTeamMember(ctx context.Context, k8sClient client.Client, memberSpec arkv1alpha1.TeamMember, namespace, teamName string, telemetryProvider telemetry.Provider, eventingProvider eventing.Provider) (TeamMember, error) {
	key := types.NamespacedName{Name: memberSpec.Name, Namespace: namespace}

	switch memberSpec.Type {
	case string(agentKey):
		var agentCRD arkv1alpha1.Agent
		if err := k8sClient.Get(ctx, key, &agentCRD); err != nil {
			return nil, fmt.Errorf("failed to get agent %s for team %s: %w", memberSpec.Name, teamName, err)
		}
		return MakeAgent(ctx, k8sClient, &agentCRD, telemetryProvider, eventingProvider)

	case "team":
		var nestedTeamCRD arkv1alpha1.Team
		if err := k8sClient.Get(ctx, key, &nestedTeamCRD); err != nil {
			return nil, fmt.Errorf("failed to get team %s for team %s: %w", memberSpec.Name, teamName, err)
		}
		return MakeTeam(ctx, k8sClient, &nestedTeamCRD, telemetryProvider, eventingProvider)

	default:
		return nil, fmt.Errorf("unsupported member type %s for member %s in team %s", memberSpec.Type, memberSpec.Name, teamName)
	}
}

func teamMemberHistory(history []Message, userInput Message, turns []Message, turn int) []Message {
	if turn == 0 {
		return slices.Clone(history)
	}

	result := slices.Clone(history)
	result = append(result, userInput)
	return append(result, turns...)
}

func memberTurnInput(userInput Message, member TeamMember, turn int) Message {
	if turn == 0 {
		return userInput
	}

	return NewUserMessage(fmt.Sprintf(
		"It is your turn, %s. Respond to the conversation above according to your own instructions.",
		member.GetName(),
	))
}

func addAgentNameToMessages(messages []Message, agentName string) []Message {
	result := make([]Message, len(messages))
	copy(result, messages)
	for i := range result {
		if result[i].OfAssistant != nil {
			result[i].OfAssistant.Name = openai.String(agentName)
		}
	}
	return result
}
