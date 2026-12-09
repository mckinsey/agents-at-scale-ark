'use client';

import { useEffect, useRef } from 'react';

import { chatService, queryWatchService } from '@/lib/services';
import type { ChatResponse } from '@/lib/services/chat';
import type { QueryChangeSignal } from '@/lib/services/query-watch';
import type { ExtendedChatMessage } from '@/lib/types/chat-message';
import {
  buildPollResultMessages,
  findTurnStartIndex,
  stripEmptyAssistantPlaceholder,
} from '@/lib/utils/chat-turn';

export const RESUME_POLL_INTERVAL_MS = 1000;

interface ResumeRun {
  stopped: boolean;
  owner: boolean;
}

interface UseResumeRunningQueryParams {
  namespace: string;
  chatKey: string;
  activeQueryName?: string;
  isProcessing: boolean;
  setIsProcessing: (value: boolean) => void;
  setProcessingPhase: (phase: string | undefined) => void;
  updateChatMessages: (
    updater: (prev: ExtendedChatMessage[]) => ExtendedChatMessage[],
  ) => void;
  clearActiveQuery: () => void;
  onResume: (queryName: string, stop: () => void) => void;
  restorePendingApproval: (queryName: string) => Promise<boolean>;
}

function buildResumedTurn(
  result: ChatResponse,
  queryName: string,
  currentTurn: ExtendedChatMessage[],
): ExtendedChatMessage[] {
  const resultMessages = buildPollResultMessages(result, queryName).filter(
    msg => msg.role !== 'user',
  );
  return resultMessages.length > 0
    ? resultMessages
    : stripEmptyAssistantPlaceholder(currentTurn);
}

function withoutFailedMessages(
  messages: ExtendedChatMessage[],
): ExtendedChatMessage[] {
  const turnStartIndex = findTurnStartIndex(messages);
  return [
    ...messages.slice(0, turnStartIndex),
    ...messages
      .slice(turnStartIndex)
      .filter(msg => msg.metadata?.status !== 'failed'),
  ];
}

async function hasRestoredApproval(
  restorePendingApproval: (queryName: string) => Promise<boolean>,
  queryName: string,
): Promise<boolean> {
  try {
    return await restorePendingApproval(queryName);
  } catch (err) {
    console.error('Failed to restore pending approval:', err);
    return false;
  }
}

function finishResumedQuery(
  {
    updateChatMessages,
    clearActiveQuery,
    setIsProcessing,
    setProcessingPhase,
  }: UseResumeRunningQueryParams,
  result: ChatResponse,
  queryName: string,
): void {
  updateChatMessages(prev => {
    const turnStartIndex = findTurnStartIndex(prev);
    return [
      ...prev.slice(0, turnStartIndex),
      ...buildResumedTurn(result, queryName, prev.slice(turnStartIndex)),
    ];
  });
  clearActiveQuery();
  setIsProcessing(false);
  setProcessingPhase(undefined);
}

async function resumeActiveQuery(
  params: UseResumeRunningQueryParams,
  run: ResumeRun,
  takeOverReleasedProcessing: boolean,
): Promise<void> {
  const {
    namespace,
    activeQueryName: queryName,
    isProcessing,
    setIsProcessing,
    updateChatMessages,
    onResume,
  } = params;
  if (!queryName || (isProcessing && !takeOverReleasedProcessing)) return;

  const changes = queryWatchService.open(namespace, queryName);
  onResume(queryName, () => {
    run.stopped = true;
    run.owner = false;
    changes.close();
  });
  setIsProcessing(true);
  run.owner = true;
  updateChatMessages(withoutFailedMessages);

  try {
    await followResumedQuery(params, run, queryName, changes);
  } finally {
    changes.close();
  }
}

async function followResumedQuery(
  params: UseResumeRunningQueryParams,
  run: ResumeRun,
  queryName: string,
  changes: QueryChangeSignal,
): Promise<void> {
  const {
    namespace,
    setIsProcessing,
    setProcessingPhase,
    restorePendingApproval,
  } = params;
  while (!run.stopped) {
    const result = await chatService.getQueryResult(namespace, queryName);
    if (run.stopped) return;

    if (result.transportError) {
      await changes.wait(RESUME_POLL_INTERVAL_MS);
      continue;
    }

    if (result.terminal) {
      run.owner = false;
      finishResumedQuery(params, result, queryName);
      return;
    }

    if (
      result.status === 'input-required' &&
      (await hasRestoredApproval(restorePendingApproval, queryName))
    ) {
      run.owner = false;
      setIsProcessing(false);
      setProcessingPhase(undefined);
      return;
    }

    setProcessingPhase(result.status);
    await changes.wait(RESUME_POLL_INTERVAL_MS);
  }
}

export function useResumeRunningQuery(
  params: UseResumeRunningQueryParams,
): void {
  const paramsRef = useRef(params);
  useEffect(() => {
    paramsRef.current = params;
  });

  const { namespace, chatKey } = params;
  const releasedProcessingRef = useRef(false);

  useEffect(() => {
    if (!namespace) return;
    const run: ResumeRun = { stopped: false, owner: false };
    const takeOverReleasedProcessing = releasedProcessingRef.current;
    releasedProcessingRef.current = false;
    void resumeActiveQuery(paramsRef.current, run, takeOverReleasedProcessing);
    return () => {
      run.stopped = true;
      if (run.owner) {
        run.owner = false;
        releasedProcessingRef.current = true;
        paramsRef.current.setIsProcessing(false);
        paramsRef.current.setProcessingPhase(undefined);
      }
    };
  }, [namespace, chatKey]);
}
