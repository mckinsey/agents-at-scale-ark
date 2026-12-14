/* Copyright 2025. McKinsey & Company */

package v1alpha1

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestIsTerminalPhase(t *testing.T) {
	terminal := []string{QueryPhaseDone, QueryPhaseError, QueryPhaseCanceled, QueryPhaseCancelled}
	for _, phase := range terminal {
		require.True(t, IsTerminalPhase(phase), phase)
	}

	nonTerminal := []string{"", QueryPhasePending, QueryPhaseProvisioning, QueryPhaseRunning, QueryPhaseQueued, QueryPhaseInputRequired, "unknown"}
	for _, phase := range nonTerminal {
		require.False(t, IsTerminalPhase(phase), phase)
	}
}
