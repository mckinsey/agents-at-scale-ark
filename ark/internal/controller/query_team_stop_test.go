/* Copyright 2025. McKinsey & Company */

package controller

import (
	"context"
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"
	"trpc.group/trpc-go/trpc-a2a-go/protocol"

	arkv1alpha1 "mckinsey.com/ark/api/v1alpha1"
	arka2a "mckinsey.com/ark/internal/a2a"
)

func teamStopResult(teamStop map[string]any) *protocol.MessageResult {
	return &protocol.MessageResult{Result: &protocol.Message{
		Role:  protocol.MessageRoleAgent,
		Parts: []protocol.Part{protocol.NewTextPart("response")},
		Metadata: map[string]any{
			arka2a.QueryExtensionMetadataKey: map[string]any{"teamStop": teamStop},
		},
	}}
}

func TestExtractEngineResponseMetaReadsTheTeamStop(t *testing.T) {
	engineMeta := extractEngineResponseMeta(teamStopResult(map[string]any{
		"reason":  "MaxTurnsReached",
		"message": "Team conversation reached maximum turns limit (3)",
	}))

	assert.Equal(t, "MaxTurnsReached", engineMeta.TeamStopReason)
	assert.Equal(t, "Team conversation reached maximum turns limit (3)", engineMeta.TeamStopMessage)
}

func TestSetConditionTeamStoppedEarly(t *testing.T) {
	cases := map[string]struct {
		reason string
		status metav1.ConditionStatus
	}{
		"max turns":         {reason: "MaxTurnsReached", status: metav1.ConditionTrue},
		"invalid selection": {reason: "InvalidSelection", status: metav1.ConditionTrue},
		"no selection":      {reason: "NoSelection", status: metav1.ConditionTrue},
		"finished":          {reason: teamStopFinished, status: metav1.ConditionFalse},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			q := newRetryTestQuery()
			r := &QueryReconciler{}

			r.setConditionTeamStoppedEarly(q, engineResponseMeta{TeamStopReason: tc.reason, TeamStopMessage: "why"})

			cond := meta.FindStatusCondition(q.Status.Conditions, string(arkv1alpha1.QueryTeamStoppedEarly))
			require.NotNil(t, cond)
			assert.Equal(t, tc.status, cond.Status)
			assert.Equal(t, tc.reason, cond.Reason)
			assert.Equal(t, "why", cond.Message)
		})
	}
}

func TestSetConditionTeamStoppedEarlySkipsTargetsThatDoNotReport(t *testing.T) {
	q := newRetryTestQuery()

	(&QueryReconciler{}).setConditionTeamStoppedEarly(q, engineResponseMeta{})

	assert.Nil(t, meta.FindStatusCondition(q.Status.Conditions, string(arkv1alpha1.QueryTeamStoppedEarly)))
}

func TestTeamStoppedEarlySurvivesTheStatusRefetch(t *testing.T) {
	q := traceQuery("[]")
	c := fake.NewClientBuilder().WithScheme(newTestScheme()).
		WithObjects(q).
		WithStatusSubresource(&arkv1alpha1.Query{}).
		Build()
	r := &QueryReconciler{Client: c, Scheme: c.Scheme()}
	r.setConditionTeamStoppedEarly(q, engineResponseMeta{TeamStopReason: "MaxTurnsReached", TeamStopMessage: "limit"})

	require.NoError(t, r.persistTerminalResult(context.Background(), q, statusDone, &metav1.Duration{}))

	got := getQuery(t, c)
	cond := meta.FindStatusCondition(got.Status.Conditions, string(arkv1alpha1.QueryTeamStoppedEarly))
	require.NotNil(t, cond)
	assert.Equal(t, "MaxTurnsReached", cond.Reason)
}

func TestSetConditionTeamStoppedEarlyAcceptsOnlyKnownReasons(t *testing.T) {
	q := newRetryTestQuery()

	(&QueryReconciler{}).setConditionTeamStoppedEarly(q, engineResponseMeta{TeamStopReason: "max turns!", TeamStopMessage: "why"})

	cond := meta.FindStatusCondition(q.Status.Conditions, string(arkv1alpha1.QueryTeamStoppedEarly))
	require.NotNil(t, cond)
	assert.Equal(t, teamStopUnknown, cond.Reason)
	assert.Equal(t, metav1.ConditionTrue, cond.Status)
}

func TestSetConditionTeamStoppedEarlyBoundsTheMessage(t *testing.T) {
	q := newRetryTestQuery()

	(&QueryReconciler{}).setConditionTeamStoppedEarly(q, engineResponseMeta{
		TeamStopReason:  "InvalidSelection",
		TeamStopMessage: strings.Repeat("é", 40_000),
	})

	cond := meta.FindStatusCondition(q.Status.Conditions, string(arkv1alpha1.QueryTeamStoppedEarly))
	require.NotNil(t, cond)
	assert.LessOrEqual(t, len(cond.Message), teamStopMessageSize)
	assert.True(t, utf8.ValidString(cond.Message))
}
