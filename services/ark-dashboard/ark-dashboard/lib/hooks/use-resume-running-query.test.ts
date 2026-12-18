import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { chatService } from '@/lib/services';
import type { ChatResponse } from '@/lib/services/chat';
import type { ExtendedChatMessage } from '@/lib/types/chat-message';
import { QUERY_NOT_FOUND_MESSAGE } from '@/lib/utils/chat-turn';

import { useResumeRunningQuery } from './use-resume-running-query';

vi.mock('@/lib/services', () => ({
  queryWatchService: {
    open: () => ({
      wait: (fallbackMs: number) =>
        new Promise<boolean>(resolve =>
          setTimeout(() => resolve(false), fallbackMs),
        ),
      isLive: () => false,
      close: vi.fn(),
    }),
  },
  chatService: {
    getQueryResult: vi.fn(),
  },
}));

type MessagesUpdater = (prev: ExtendedChatMessage[]) => ExtendedChatMessage[];

function createParams(
  messages: ExtendedChatMessage[],
  overrides: Partial<Parameters<typeof useResumeRunningQuery>[0]> = {},
) {
  const state = { messages };
  const params = {
    namespace: 'test-namespace',
    chatKey: 'agent-test-agent',
    activeQueryName: 'q1',
    isProcessing: false,
    setIsProcessing: vi.fn(),
    setProcessingPhase: vi.fn(),
    updateChatMessages: vi.fn((updater: MessagesUpdater) => {
      state.messages = updater(state.messages);
    }),
    clearActiveQuery: vi.fn(),
    onResume: vi.fn(),
    restorePendingApproval: vi.fn().mockResolvedValue(false),
    ...overrides,
  };
  return { params, state };
}

describe('useResumeRunningQuery', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('does nothing until the namespace is resolved', async () => {
    const { params } = createParams([{ role: 'user', content: 'hello' }], {
      namespace: '',
    });

    renderHook(() => useResumeRunningQuery(params));

    await Promise.resolve();
    expect(chatService.getQueryResult).not.toHaveBeenCalled();
    expect(params.onResume).not.toHaveBeenCalled();
  });

  it('does nothing while a turn is already in flight', async () => {
    const { params } = createParams([{ role: 'user', content: 'hello' }], {
      isProcessing: true,
    });

    renderHook(() => useResumeRunningQuery(params));

    await Promise.resolve();
    expect(chatService.getQueryResult).not.toHaveBeenCalled();
  });

  it('shows the plain response of a done query without raw messages', async () => {
    const { params, state } = createParams([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'partial' },
    ]);
    vi.mocked(chatService.getQueryResult).mockResolvedValueOnce({
      status: 'done',
      terminal: true,
      response: 'final answer',
    });

    renderHook(() => useResumeRunningQuery(params));

    await waitFor(() => {
      expect(params.clearActiveQuery).toHaveBeenCalled();
    });
    expect(chatService.getQueryResult).toHaveBeenCalledWith(
      'test-namespace',
      'q1',
    );
    expect(state.messages).toEqual([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'final answer' },
    ]);
    expect(params.setIsProcessing).toHaveBeenLastCalledWith(false);
  });

  it('keeps the partial turn of a done query that returned nothing', async () => {
    const { params, state } = createParams([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'partial' },
    ]);
    vi.mocked(chatService.getQueryResult).mockResolvedValueOnce({
      status: 'done',
      terminal: true,
    });

    renderHook(() => useResumeRunningQuery(params));

    await waitFor(() => {
      expect(params.clearActiveQuery).toHaveBeenCalled();
    });
    expect(state.messages).toEqual([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'partial' },
    ]);
  });

  it('falls back to a generic message for an error without a response', async () => {
    const { params, state } = createParams([
      { role: 'user', content: 'hello' },
    ]);
    vi.mocked(chatService.getQueryResult).mockResolvedValueOnce({
      status: 'error',
      terminal: true,
    });

    renderHook(() => useResumeRunningQuery(params));

    await waitFor(() => {
      expect(params.clearActiveQuery).toHaveBeenCalled();
    });
    expect(state.messages).toEqual([
      { role: 'user', content: 'hello' },
      {
        role: 'assistant',
        content: 'Query failed',
        metadata: { status: 'failed', queryName: 'q1' },
      },
    ]);
  });

  it('tells the user when the query no longer exists', async () => {
    const { params, state } = createParams([
      { role: 'user', content: 'hello' },
      {
        role: 'assistant',
        content: '',
        approvalRequest: {
          type: 'tool_approval_request',
          taskId: 't1',
          toolCalls: [],
        },
      },
    ]);
    vi.mocked(chatService.getQueryResult).mockResolvedValueOnce({
      status: 'unknown',
      terminal: true,
      notFound: true,
    });

    renderHook(() => useResumeRunningQuery(params));

    await waitFor(() => {
      expect(params.clearActiveQuery).toHaveBeenCalled();
    });
    expect(state.messages).toEqual([
      { role: 'user', content: 'hello' },
      { role: 'system', content: QUERY_NOT_FOUND_MESSAGE },
    ]);
    expect(params.setIsProcessing).toHaveBeenLastCalledWith(false);
  });

  it('keeps the turn and retries when the API cannot be reached', async () => {
    const { params, state } = createParams([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'partial' },
    ]);
    vi.mocked(chatService.getQueryResult)
      .mockResolvedValueOnce({
        status: 'error',
        terminal: true,
        transportError: true,
      })
      .mockResolvedValueOnce({
        status: 'done',
        terminal: true,
        response: 'final answer',
      });

    renderHook(() => useResumeRunningQuery(params));

    await waitFor(() => {
      expect(chatService.getQueryResult).toHaveBeenCalledTimes(1);
    });
    expect(params.clearActiveQuery).not.toHaveBeenCalled();
    expect(state.messages).toEqual([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'partial' },
    ]);

    await waitFor(
      () => {
        expect(params.clearActiveQuery).toHaveBeenCalled();
      },
      { timeout: 3000 },
    );
    expect(chatService.getQueryResult).toHaveBeenCalledTimes(2);
    expect(state.messages).toEqual([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'final answer' },
    ]);
  });

  it('keeps the partial turn of a canceled query', async () => {
    const { params, state } = createParams([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'partial' },
      { role: 'assistant', content: '' },
    ]);
    vi.mocked(chatService.getQueryResult).mockResolvedValueOnce({
      status: 'canceled',
      terminal: true,
    });

    renderHook(() => useResumeRunningQuery(params));

    await waitFor(() => {
      expect(params.clearActiveQuery).toHaveBeenCalled();
    });
    expect(state.messages).toEqual([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'partial' },
    ]);
  });

  it('keeps polling when restoring the approval fails', async () => {
    const { params, state } = createParams(
      [{ role: 'user', content: 'hello' }],
      {
        restorePendingApproval: vi
          .fn()
          .mockRejectedValueOnce(new Error('task not found')),
      },
    );
    vi.mocked(chatService.getQueryResult)
      .mockResolvedValueOnce({ status: 'input-required', terminal: false })
      .mockResolvedValueOnce({
        status: 'done',
        terminal: true,
        response: 'final answer',
      });
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    renderHook(() => useResumeRunningQuery(params));

    await waitFor(
      () => {
        expect(params.clearActiveQuery).toHaveBeenCalled();
      },
      { timeout: 3000 },
    );
    expect(params.restorePendingApproval).toHaveBeenCalledWith('q1');
    expect(consoleError).toHaveBeenCalledWith(
      'Failed to restore pending approval:',
      expect.any(Error),
    );
    expect(state.messages).toEqual([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'final answer' },
    ]);
    consoleError.mockRestore();
  });

  it('ignores a result that arrives after the resume was stopped', async () => {
    const { params, state } = createParams([
      { role: 'user', content: 'hello' },
    ]);
    let resolveResult: ((value: ChatResponse) => void) | undefined;
    vi.mocked(chatService.getQueryResult).mockImplementationOnce(
      () =>
        new Promise<ChatResponse>(resolve => {
          resolveResult = resolve;
        }),
    );

    const { unmount } = renderHook(() => useResumeRunningQuery(params));

    await waitFor(() => {
      expect(chatService.getQueryResult).toHaveBeenCalled();
    });
    unmount();
    resolveResult?.({ status: 'done', terminal: true, response: 'late' });
    await Promise.resolve();

    expect(params.clearActiveQuery).not.toHaveBeenCalled();
    expect(state.messages).toEqual([{ role: 'user', content: 'hello' }]);
  });

  it('releases the processing state when it stops polling for a namespace switch', async () => {
    const { params } = createParams([{ role: 'user', content: 'hello' }]);
    vi.mocked(chatService.getQueryResult).mockResolvedValue({
      status: 'running',
      terminal: false,
    });

    const view = renderHook(
      ({ namespace, chatKey, activeQueryName }) =>
        useResumeRunningQuery({
          ...params,
          namespace,
          chatKey,
          activeQueryName,
        }),
      {
        initialProps: {
          namespace: 'test-namespace',
          chatKey: 'test-namespace/agent-test-agent',
          activeQueryName: 'q1' as string | undefined,
        },
      },
    );
    await waitFor(() => {
      expect(params.setIsProcessing).toHaveBeenCalledWith(true);
    });

    view.rerender({
      namespace: 'other-namespace',
      chatKey: 'other-namespace/agent-test-agent',
      activeQueryName: undefined,
    });

    expect(params.setIsProcessing).toHaveBeenLastCalledWith(false);
    expect(params.setProcessingPhase).toHaveBeenLastCalledWith(undefined);
    expect(params.clearActiveQuery).not.toHaveBeenCalled();
  });

  it('leaves the processing state alone when a new turn has taken over', async () => {
    const { params } = createParams([{ role: 'user', content: 'hello' }]);
    vi.mocked(chatService.getQueryResult).mockResolvedValue({
      status: 'running',
      terminal: false,
    });

    const view = renderHook(() => useResumeRunningQuery(params));
    await waitFor(() => {
      expect(params.onResume).toHaveBeenCalled();
    });
    const stopResume = vi.mocked(params.onResume).mock.calls[0][1];
    stopResume();
    const callsBeforeUnmount = vi.mocked(params.setIsProcessing).mock.calls
      .length;

    view.unmount();

    expect(params.setIsProcessing).toHaveBeenCalledTimes(callsBeforeUnmount);
  });

  it('resumes the next chat after releasing the processing state of the previous one', async () => {
    const { params } = createParams([{ role: 'user', content: 'hello' }]);
    vi.mocked(chatService.getQueryResult).mockResolvedValue({
      status: 'running',
      terminal: false,
    });

    const view = renderHook(
      ({ namespace, chatKey, activeQueryName, isProcessing }) =>
        useResumeRunningQuery({
          ...params,
          namespace,
          chatKey,
          activeQueryName,
          isProcessing,
        }),
      {
        initialProps: {
          namespace: 'test-namespace',
          chatKey: 'test-namespace/agent-test-agent',
          activeQueryName: 'q1',
          isProcessing: false,
        },
      },
    );
    await waitFor(() => {
      expect(chatService.getQueryResult).toHaveBeenCalledWith(
        'test-namespace',
        'q1',
      );
    });

    view.rerender({
      namespace: 'other-namespace',
      chatKey: 'other-namespace/agent-test-agent',
      activeQueryName: 'q2',
      isProcessing: true,
    });

    await waitFor(() => {
      expect(chatService.getQueryResult).toHaveBeenCalledWith(
        'other-namespace',
        'q2',
      );
    });
    expect(params.setIsProcessing).toHaveBeenLastCalledWith(true);
  });

  it('does not resume the next chat while a new turn owns the processing state', async () => {
    const { params } = createParams([{ role: 'user', content: 'hello' }]);
    vi.mocked(chatService.getQueryResult).mockResolvedValue({
      status: 'running',
      terminal: false,
    });

    const view = renderHook(
      ({ namespace, chatKey, activeQueryName, isProcessing }) =>
        useResumeRunningQuery({
          ...params,
          namespace,
          chatKey,
          activeQueryName,
          isProcessing,
        }),
      {
        initialProps: {
          namespace: 'test-namespace',
          chatKey: 'test-namespace/agent-test-agent',
          activeQueryName: 'q1',
          isProcessing: false,
        },
      },
    );
    await waitFor(() => {
      expect(params.onResume).toHaveBeenCalled();
    });
    vi.mocked(params.onResume).mock.calls[0][1]();

    view.rerender({
      namespace: 'other-namespace',
      chatKey: 'other-namespace/agent-test-agent',
      activeQueryName: 'q2',
      isProcessing: true,
    });
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(chatService.getQueryResult).not.toHaveBeenCalledWith(
      'other-namespace',
      'q2',
    );
  });
});
