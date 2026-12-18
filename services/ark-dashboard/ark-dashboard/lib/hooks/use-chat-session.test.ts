import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { chatHistoryAtom } from '@/atoms/chat-history';
import { CHAT_STREAMING_FEATURE_KEY } from '@/atoms/experimental-features';
import { agentsService, chatService, queryWatchService } from '@/lib/services';
import { BrokerUnavailableError, type ChatResponse } from '@/lib/services/chat';
import { QUERY_NOT_FOUND_MESSAGE } from '@/lib/utils/chat-turn';
import { trackEvent } from '@/lib/analytics/singleton';

import { buildChatKey, useChatSession } from './use-chat-session';

const namespaceState = vi.hoisted(() => ({ namespace: 'default' }));

vi.mock('@/lib/hooks/use-query-mcp-headers', () => ({
  useQueryMcpHeaders: () => ({
    visible: false,
    rows: [],
    errors: {},
    hasErrors: false,
    toApiOverrides: () => undefined,
  }),
}));

vi.mock('@/providers/NamespaceProvider', () => ({
  useNamespace: () => ({
    namespace: namespaceState.namespace,
    isNamespaceResolved: true,
    isPending: false,
    readOnlyMode: false,
  }),
}));

vi.mock('@/lib/services/agents', async () => ({
  agentsService: (await import('@/lib/services')).agentsService,
}));

vi.mock('@/lib/services', () => ({
  queryWatchService: {
    open: vi.fn(() => ({
      wait: (fallbackMs: number) =>
        new Promise<boolean>(resolve =>
          setTimeout(() => resolve(false), fallbackMs),
        ),
      isLive: () => false,
      close: vi.fn(),
    })),
  },
  chatService: {
    startStreamChatResponse: vi.fn(),
    getQueryResult: vi.fn(),
    getQuery: vi.fn(),
    resolveMemoryNotice: vi
      .fn()
      .mockResolvedValue({ settled: true, notice: null }),
    submitChatQuery: vi.fn(),
    cancelQuery: vi.fn(),
    getA2ATask: vi.fn(),
  },
  agentsService: {
    getByName: vi.fn(),
  },
}));

const mockInvalidateQueriesList = vi.fn();

vi.mock('@/lib/services/queries-hooks', () => ({
  useInvalidateQueriesList: () => mockInvalidateQueriesList,
}));

vi.mock('@/lib/analytics/singleton', () => ({
  trackEvent: vi.fn(),
}));

vi.mock('@/lib/analytics/utils', () => ({
  hashPromptSync: vi.fn(() => 'test-hash'),
}));

function createWrapper(store?: ReturnType<typeof createStore>) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return ({ children }: { children: React.ReactNode }) =>
    React.createElement(
      QueryClientProvider,
      { client: queryClient },
      React.createElement(Provider, { store }, children),
    );
}

// The real chunk stream is an async generator; wrap array fixtures so tests
// pass the same shape the hook consumes.
async function* toAsyncIterable<T>(items: T[]): AsyncGenerator<T> {
  for (const item of items) {
    yield item;
  }
}

// Shaped like the DOM AbortError the real fetch throws.
function makeAbortError(): Error {
  return Object.assign(new Error('Aborted'), { name: 'AbortError' });
}


function emitPhaseFromStream(phase: string) {
  const start = vi.mocked(chatService.startStreamChatResponse);
  const streamImplementation = start.getMockImplementation();
  if (!streamImplementation) {
    throw new Error('Mock startStreamChatResponse before emitting a phase');
  }
  start.mockImplementation(async (...args) => {
    args[4]?.onQueryPhase?.(phase);
    return streamImplementation(...args);
  });
}

describe('useChatSession - Approval Handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetAllMocks();
    vi.mocked(agentsService.getByName).mockResolvedValue(null);
    vi.mocked(chatService.resolveMemoryNotice).mockResolvedValue({
      settled: true,
      notice: null,
    });
    globalThis.sessionStorage?.clear();
  });

  describe('Tool Approval Detection', () => {
    it('detects tool_approval_request event in stream', async () => {
      const mockChunks = [
        {
          type: 'tool_approval_request',
          toolCalls: [
            {
              id: 'call-1',
              type: 'function',
              function: { name: 'dangerous-tool', arguments: '{}' },
            },
          ],
          timeout: '5m',
          onTimeout: 'reject',
        },
      ];

      vi.mocked(chatService.startStreamChatResponse).mockResolvedValueOnce({
        queryName: 'test-query-123',
        chunks: toAsyncIterable(mockChunks),
      });

      const { result } = renderHook(() =>
        useChatSession({ name: 'test-agent', type: 'agent' }),
        { wrapper: createWrapper() },
      );

      await act(async () => {
        await result.current.sendMessage('test message');
      });

      await waitFor(() => {
        const messages = result.current.messages;
        const approvalMessage = messages.find(
          msg => 'approvalRequest' in msg && msg.approvalRequest !== undefined,
        );
        expect(approvalMessage).toBeDefined();
      });
    });

    it('stores pending approval query reference', async () => {
      const mockChunks = [
        {
          type: 'tool_approval_request',
          toolCalls: [
            {
              id: 'call-1',
              type: 'function',
              function: { name: 'write-file', arguments: '{}' },
            },
          ],
        },
      ];

      vi.mocked(chatService.startStreamChatResponse).mockResolvedValueOnce({
        queryName: 'test-query-456',
        chunks: toAsyncIterable(mockChunks),
      });

      const { result } = renderHook(() =>
        useChatSession({ name: 'test-agent', type: 'agent' }),
        { wrapper: createWrapper() },
      );

      await act(async () => {
        await result.current.sendMessage('test message');
      });

      await waitFor(() => {
        expect(result.current.messages.length).toBeGreaterThan(1);
      });
    });

    it('does not finalize message when approval is pending', async () => {
      const mockChunks = [
        {
          type: 'tool_approval_request',
          toolCalls: [
            {
              id: 'call-1',
              type: 'function',
              function: { name: 'delete-database', arguments: '{}' },
            },
          ],
        },
      ];

      vi.mocked(chatService.startStreamChatResponse).mockResolvedValueOnce({
        queryName: 'test-query-789',
        chunks: toAsyncIterable(mockChunks),
      });

      const { result } = renderHook(() =>
        useChatSession({ name: 'test-agent', type: 'agent' }),
        { wrapper: createWrapper() },
      );

      await act(async () => {
        await result.current.sendMessage('test message');
      });

      await waitFor(() => {
        const messages = result.current.messages;
        const approvalMessage = messages.find(
          msg => 'approvalRequest' in msg,
        );
        expect(approvalMessage).toBeDefined();
      });
    });
  });

  describe('pollAfterApproval', () => {
    it('polls query status after approval', async () => {
      const mockChunks = [
        {
          type: 'tool_approval_request',
          toolCalls: [
            {
              id: 'call-1',
              type: 'function',
              function: { name: 'test-tool', arguments: '{}' },
            },
          ],
        },
      ];

      vi.mocked(chatService.startStreamChatResponse).mockResolvedValueOnce({
        queryName: 'test-query-poll',
        chunks: toAsyncIterable(mockChunks),
      });
      vi.mocked(chatService.getQueryResult).mockResolvedValueOnce({
        terminal: true,
        status: 'done',
        messages: [
          {
            role: 'assistant',
            content: 'Tool executed successfully',
          },
        ],
      });

      const { result } = renderHook(() =>
        useChatSession({ name: 'test-agent', type: 'agent' }),
        { wrapper: createWrapper() },
      );

      await act(async () => {
        await result.current.sendMessage('test message');
      });

      await waitFor(() => {
        expect(result.current.messages.length).toBeGreaterThan(1);
      });

      await act(async () => {
        await result.current.pollAfterApproval();
      });

      await waitFor(() => {
        expect(chatService.getQueryResult).toHaveBeenCalledWith(
          'default',
          'test-query-poll',
        );
      });
    });

    it('closes the watch stream when waiting after approval throws', async () => {
      vi.mocked(chatService.startStreamChatResponse).mockResolvedValueOnce({
        queryName: 'test-query-throw',
        chunks: toAsyncIterable([
          {
            type: 'tool_approval_request',
            toolCalls: [
              {
                id: 'call-1',
                type: 'function',
                function: { name: 'test-tool', arguments: '{}' },
              },
            ],
          },
        ]),
      });

      const { result } = renderHook(() =>
        useChatSession({ name: 'test-agent', type: 'agent' }),
        { wrapper: createWrapper() },
      );
      await act(async () => {
        await result.current.sendMessage('test message');
      });

      const close = vi.fn();
      vi.mocked(queryWatchService.open).mockReturnValueOnce({
        wait: vi.fn().mockRejectedValue(new Error('stream failed')),
        isLive: () => false,
        close,
      });
      await act(async () => {
        await result.current.pollAfterApproval().catch(() => {});
      });

      expect(close).toHaveBeenCalled();
      expect(result.current.isWaitingForApprovalResponse).toBe(false);
    });

    // applyTerminalResult is the third and least-travelled place the banner is
    // written from; nothing else exercises it.
    it('surfaces a memory notice carried by the post-approval result', async () => {
      const unavailable = {
        type: 'MemoryUnavailable' as const,
        message: 'no Memory backend was reachable',
      };
      async function* approvalChunks(): AsyncGenerator<
        Record<string, unknown>,
        void,
        unknown
      > {
        yield {
          type: 'tool_approval_request',
          taskId: 'task-notice',
          toolCalls: [
            {
              id: 'call-1',
              type: 'function',
              function: { name: 'test-tool', arguments: '{}' },
            },
          ],
        };
      }

      vi.mocked(chatService.startStreamChatResponse).mockResolvedValueOnce({
        queryName: 'test-query-notice',
        chunks: approvalChunks(),
      });
      vi.mocked(chatService.getQueryResult).mockResolvedValue({
        terminal: true,
        status: 'done',
        messages: [{ role: 'assistant', content: 'Tool executed' }],
        memoryLookup: { settled: true, notice: unavailable },
      });

      const { result } = renderHook(
        () => useChatSession({ name: 'test-agent', type: 'agent' }),
        { wrapper: createWrapper() },
      );

      await act(async () => {
        await result.current.sendMessage('test message');
      });

      await act(async () => {
        await result.current.pollAfterApproval();
      });

      await waitFor(() => {
        expect(result.current.memoryNotice).toEqual(unavailable);
      });
    });

    it('updates messages when query completes after approval', async () => {
      const mockChunks = [
        {
          type: 'tool_approval_request',
          toolCalls: [
            {
              id: 'call-1',
              type: 'function',
              function: { name: 'write-file', arguments: '{}' },
            },
          ],
        },
      ];

      vi.mocked(chatService.startStreamChatResponse).mockResolvedValueOnce({
        queryName: 'test-query-complete',
        chunks: toAsyncIterable(mockChunks),
      });
      vi.mocked(chatService.getQueryResult).mockResolvedValueOnce({
        terminal: true,
        status: 'done',
        messages: [
          {
            role: 'tool',
            content: 'File written successfully',
            tool_call_id: 'call-1',
          },
          {
            role: 'assistant',
            content: 'I have written the file',
          },
        ],
      });

      const { result } = renderHook(() =>
        useChatSession({ name: 'test-agent', type: 'agent' }),
        { wrapper: createWrapper() },
      );

      await act(async () => {
        await result.current.sendMessage('test message');
      });

      await waitFor(() => {
        expect(result.current.messages.length).toBeGreaterThan(1);
      });

      await act(async () => {
        await result.current.pollAfterApproval();
      });

      await waitFor(() => {
        const messages = result.current.messages;
        const toolMessage = messages.find(msg => msg.role === 'tool');
        expect(toolMessage).toBeDefined();
        expect(toolMessage?.content).toBe('File written successfully');
      });
    });

    it('handles error status after approval', async () => {
      const mockChunks = [
        {
          type: 'tool_approval_request',
          toolCalls: [
            {
              id: 'call-1',
              type: 'function',
              function: { name: 'failing-tool', arguments: '{}' },
            },
          ],
        },
      ];

      vi.mocked(chatService.startStreamChatResponse).mockResolvedValueOnce({
        queryName: 'test-query-error',
        chunks: toAsyncIterable(mockChunks),
      });
      vi.mocked(chatService.getQueryResult).mockResolvedValueOnce({
        terminal: true,
        status: 'error',
        response: 'Tool execution failed',
      });

      const { result } = renderHook(() =>
        useChatSession({ name: 'test-agent', type: 'agent' }),
        { wrapper: createWrapper() },
      );

      await act(async () => {
        await result.current.sendMessage('test message');
      });

      await waitFor(() => {
        expect(result.current.messages.length).toBeGreaterThan(1);
      });

      await act(async () => {
        await result.current.pollAfterApproval();
      });

      await waitFor(() => {
        const messages = result.current.messages;
        const errorMessage = messages.find(
          msg =>
            msg.role === 'assistant' &&
            msg.content === 'Tool execution failed',
        );
        expect(errorMessage).toBeDefined();
      });
    });

    it.skip('times out after 120 seconds of polling', async () => {
      // Requires complex fake timer handling; timeout logic covered by manual testing.
    });

    it('does nothing when no pending approval exists', async () => {
      const { result } = renderHook(() =>
        useChatSession({ name: 'test-agent', type: 'agent' }),
        { wrapper: createWrapper() },
      );

      await act(async () => {
        await result.current.pollAfterApproval();
      });

      expect(chatService.getQueryResult).not.toHaveBeenCalled();
    });

    it('stops polling when query completes', async () => {
      const mockChunks = [
        {
          type: 'tool_approval_request',
          toolCalls: [
            {
              id: 'call-1',
              type: 'function',
              function: { name: 'test-tool', arguments: '{}' },
            },
          ],
        },
      ];

      vi.mocked(chatService.startStreamChatResponse).mockResolvedValueOnce({
        queryName: 'test-query-stop',
        chunks: toAsyncIterable(mockChunks),
      });
      vi.mocked(chatService.getQueryResult).mockResolvedValueOnce({
        terminal: true,
        status: 'done',
        messages: [],
      });

      const { result } = renderHook(() =>
        useChatSession({ name: 'test-agent', type: 'agent' }),
        { wrapper: createWrapper() },
      );

      await act(async () => {
        await result.current.sendMessage('test message');
      });

      await waitFor(() => {
        expect(result.current.messages.length).toBeGreaterThan(1);
      });

      await act(async () => {
        await result.current.pollAfterApproval();
      });

      expect(chatService.getQueryResult).toHaveBeenCalled();
    });

    it('stops waiting and tells the user when the approved query times out', async () => {
      vi.mocked(chatService.startStreamChatResponse).mockResolvedValueOnce({
        queryName: 'test-query-timeout',
        chunks: toAsyncIterable([
          {
            type: 'tool_approval_request',
            toolCalls: [
              {
                id: 'call-1',
                type: 'function',
                function: { name: 'test-tool', arguments: '{}' },
              },
            ],
          },
        ]),
      });

      const { result } = renderHook(
        () => useChatSession({ name: 'test-agent', type: 'agent' }),
        { wrapper: createWrapper() },
      );
      await act(async () => {
        await result.current.sendMessage('test message');
      });

      const now = vi
        .spyOn(Date, 'now')
        .mockReturnValueOnce(0)
        .mockReturnValue(120001);
      try {
        await act(async () => {
          await result.current.pollAfterApproval();
        });
      } finally {
        now.mockRestore();
      }

      expect(chatService.getQueryResult).not.toHaveBeenCalled();
      expect(result.current.messages.at(-1)).toMatchObject({
        role: 'system',
        content: 'Query timed out waiting for response after approval',
      });
      expect(result.current.isProcessing).toBe(false);
      expect(result.current.isWaitingForApprovalResponse).toBe(false);
    });

    it('keeps waiting when reading the query fails after approval', async () => {
      vi.mocked(chatService.startStreamChatResponse).mockResolvedValueOnce({
        queryName: 'test-query-retry',
        chunks: toAsyncIterable([
          {
            type: 'tool_approval_request',
            toolCalls: [
              {
                id: 'call-1',
                type: 'function',
                function: { name: 'test-tool', arguments: '{}' },
              },
            ],
          },
        ]),
      });
      const failure = new Error('api unavailable');
      vi.mocked(chatService.getQueryResult)
        .mockRejectedValueOnce(failure)
        .mockResolvedValueOnce({
          terminal: true,
          status: 'done',
          messages: [{ role: 'assistant', content: 'Recovered answer' }],
        });
      const consoleError = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});

      const { result } = renderHook(
        () => useChatSession({ name: 'test-agent', type: 'agent' }),
        { wrapper: createWrapper() },
      );
      await act(async () => {
        await result.current.sendMessage('test message');
      });

      vi.mocked(queryWatchService.open).mockReturnValueOnce({
        wait: vi.fn().mockResolvedValue(true),
        isLive: () => true,
        close: vi.fn(),
      });
      await act(async () => {
        await result.current.pollAfterApproval();
      });

      expect(consoleError).toHaveBeenCalledWith(
        '[HITL Debug] Error polling after approval:',
        failure,
      );
      consoleError.mockRestore();
      expect(chatService.getQueryResult).toHaveBeenCalledTimes(2);
      expect(result.current.messages.at(-1)).toMatchObject({
        role: 'assistant',
        content: 'Recovered answer',
      });
    });
  });
});

describe('useChatSession - Conversation ID Continuity', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetAllMocks();
    vi.mocked(agentsService.getByName).mockResolvedValue(null);
    vi.mocked(chatService.resolveMemoryNotice).mockResolvedValue({
      settled: true,
      notice: null,
    });
    globalThis.sessionStorage?.clear();
  });

  function contentChunkWithoutConversationId() {
    return [
      {
        id: 'chatcmpl-1',
        choices: [{ delta: { content: 'Hello' }, finish_reason: 'stop' }],
      },
    ];
  }

  function finalChunkWithConversationId(conversationId: string) {
    return [
      {
        id: 'chatcmpl-final',
        ark: {
          completedQuery: {
            metadata: { name: 'test-query' },
            status: { conversationId },
          },
        },
      },
    ];
  }

  it('releases the chunk stream when the loop breaks early on an error chunk', async () => {
    const cleanup = vi.fn();
    async function* erroringChunks(): AsyncGenerator<Record<string, unknown>> {
      try {
        yield { error: { message: 'boom' } };
        yield { choices: [{ delta: { content: 'unreached' } }] };
      } finally {
        cleanup();
      }
    }
    vi.mocked(chatService.startStreamChatResponse).mockResolvedValueOnce({
      queryName: 'test-query-error-break',
      chunks: erroringChunks(),
    });

    const { result } = renderHook(
      () => useChatSession({ name: 'test-agent', type: 'agent' }),
      { wrapper: createWrapper() },
    );

    await act(async () => {
      await result.current.sendMessage('hello');
    });

    // The error chunk breaks the consumer loop; stopStreamOnSignal must
    // propagate that to the source generator so its reader is released.
    await waitFor(() => {
      expect(cleanup).toHaveBeenCalled();
    });
  });

  it('fetches conversationId via getQuery when the final stream chunk is missing', async () => {
    vi.mocked(chatService.startStreamChatResponse).mockResolvedValueOnce({
      queryName: 'test-query-missing-final',
      chunks: toAsyncIterable(contentChunkWithoutConversationId()),
    });
    vi.mocked(chatService.getQuery).mockResolvedValueOnce({
      status: { conversationId: 'conv-fallback' },
    } as Awaited<ReturnType<typeof chatService.getQuery>>);

    const { result } = renderHook(
      () => useChatSession({ name: 'test-agent', type: 'agent' }),
      { wrapper: createWrapper() },
    );

    await act(async () => {
      await result.current.sendMessage('hello');
    });

    await waitFor(() => {
      expect(chatService.getQuery).toHaveBeenCalledWith(
        'default',
        'test-query-missing-final',
      );
    });
  });

  it('passes the recovered conversationId to the next query, restoring continuity', async () => {
    vi.mocked(chatService.startStreamChatResponse)
      .mockResolvedValueOnce({
        queryName: 'test-query-first',
        chunks: toAsyncIterable(contentChunkWithoutConversationId()),
      })
      .mockResolvedValueOnce({
        queryName: 'test-query-second',
        chunks: toAsyncIterable(contentChunkWithoutConversationId()),
      });
    vi.mocked(chatService.getQuery).mockResolvedValue({
      status: { conversationId: 'conv-fallback' },
    } as Awaited<ReturnType<typeof chatService.getQuery>>);

    const { result } = renderHook(
      () => useChatSession({ name: 'test-agent', type: 'agent' }),
      { wrapper: createWrapper() },
    );

    await act(async () => {
      await result.current.sendMessage('first message');
    });

    await waitFor(() => {
      expect(chatService.getQuery).toHaveBeenCalledWith('default', 'test-query-first');
    });

    await act(async () => {
      await result.current.sendMessage('second message');
    });

    await waitFor(() => {
      expect(chatService.startStreamChatResponse).toHaveBeenCalledTimes(2);
    });

    const secondCallArgs = vi.mocked(chatService.startStreamChatResponse).mock
      .calls[1];
    expect(secondCallArgs[4]).toMatchObject({
      conversationId: 'conv-fallback',
    });
  });

  it('does not call getQuery when the stream already provides a conversationId', async () => {
    vi.mocked(chatService.startStreamChatResponse).mockResolvedValueOnce({
      queryName: 'test-query-has-final',
      chunks: toAsyncIterable(finalChunkWithConversationId('conv-from-stream')),
    });

    const { result } = renderHook(
      () => useChatSession({ name: 'test-agent', type: 'agent' }),
      { wrapper: createWrapper() },
    );

    await act(async () => {
      await result.current.sendMessage('hello');
    });

    await waitFor(() => {
      expect(result.current.isProcessing).toBe(false);
    });

    expect(chatService.getQuery).not.toHaveBeenCalled();
  });

  it('recovers gracefully when the getQuery fallback throws', async () => {
    vi.mocked(chatService.startStreamChatResponse).mockResolvedValueOnce({
      queryName: 'test-query-throws',
      chunks: toAsyncIterable(contentChunkWithoutConversationId()),
    });
    vi.mocked(chatService.getQuery).mockRejectedValueOnce(
      new Error('network error'),
    );

    const { result } = renderHook(
      () => useChatSession({ name: 'test-agent', type: 'agent' }),
      { wrapper: createWrapper() },
    );

    await act(async () => {
      await result.current.sendMessage('hello');
    });

    await waitFor(() => {
      expect(chatService.getQuery).toHaveBeenCalledWith('default', 'test-query-throws');
    });

    expect(result.current.error).toBeNull();
  });

  describe('Approval Message Display', () => {
    it.skip('includes query name in approval message metadata', async () => {
        const mockChunks = [
          {
            type: 'tool_approval_request',
            toolCalls: [
              {
                id: 'call-1',
                type: 'function',
                function: { name: 'test-tool', arguments: '{}' },
              },
            ],
          },
        ];

        vi.mocked(chatService.startStreamChatResponse).mockResolvedValueOnce({
          queryName: 'test-query-metadata',
          chunks: toAsyncIterable(mockChunks),
        });

        const { result } = renderHook(() =>
          useChatSession({ name: 'test-agent', type: 'agent' }),
          { wrapper: createWrapper() },
        );

        await act(async () => {
          await result.current.sendMessage('test message');
        });

        await waitFor(
          () => {
            const messages = result.current.messages;
            const approvalMessage = messages.find(
              msg =>
                'approvalRequest' in msg && msg.approvalRequest !== undefined,
            );
            expect(approvalMessage).toBeDefined();
            expect(approvalMessage?.metadata?.queryName).toBe(
              'test-query-metadata',
            );
          },
          { timeout: 10000 },
        );
    });

    it.skip('preserves tool call information in approval message', async () => {
        const toolCalls = [
          {
            id: 'call-1',
            type: 'function',
            function: {
              name: 'write-file',
              arguments: '{"path": "/tmp/test.txt", "content": "test"}',
            },
          },
          {
            id: 'call-2',
            type: 'function',
            function: {
              name: 'delete-file',
              arguments: '{"path": "/tmp/old.txt"}',
            },
          },
        ];

        const mockChunks = [
          {
            type: 'tool_approval_request',
            toolCalls,
          },
        ];

        vi.mocked(chatService.startStreamChatResponse).mockResolvedValueOnce({
          queryName: 'test-query-tools',
          chunks: toAsyncIterable(mockChunks),
        });

        const { result } = renderHook(() =>
          useChatSession({ name: 'test-agent', type: 'agent' }),
          { wrapper: createWrapper() },
        );

        await act(async () => {
          await result.current.sendMessage('test message');
        });

        await waitFor(
          () => {
            const messages = result.current.messages;
            const approvalMessage = messages.find(
              msg =>
                'approvalRequest' in msg && msg.approvalRequest !== undefined,
            );
            expect(approvalMessage).toBeDefined();
            expect(
              (
                approvalMessage as {
                  approvalRequest?: { toolCalls?: unknown[] };
                }
              ).approvalRequest?.toolCalls,
            ).toHaveLength(2);
          },
          { timeout: 10000 },
        );
    });
  });
});

describe('useChatSession - Stream force-close (#2862)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetAllMocks();
    vi.mocked(agentsService.getByName).mockResolvedValue(null);
    vi.mocked(chatService.resolveMemoryNotice).mockResolvedValue({
      settled: true,
      notice: null,
    });
    globalThis.sessionStorage?.clear();
  });

  it('fires chat_stream_force_closed when a terminal phase force-closes a hung stream', async () => {
    vi.mocked(chatService.startStreamChatResponse).mockImplementation(
      async (_namespace, _input, _targetType, _targetName, options) => {
        async function* hung(): AsyncGenerator<Record<string, unknown>> {
          yield { choices: [{ delta: { content: 'x' } }] };
          await new Promise<void>((_resolve, reject) => {
            if (options?.abortSignal?.aborted) return reject(makeAbortError());
            options?.abortSignal?.addEventListener(
              'abort',
              () => reject(makeAbortError()),
              { once: true },
            );
          });
        }
        return { queryName: 'q-force', chunks: hung() };
      },
    );
    emitPhaseFromStream('done');

    const { result } = renderHook(
      () => useChatSession({ name: 'test-agent', type: 'agent' }),
      { wrapper: createWrapper() },
    );
    await act(async () => {
      await result.current.sendMessage('hello');
    });

    await waitFor(() => {
      expect(vi.mocked(trackEvent)).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'chat_stream_force_closed' }),
      );
    });
  });

  function mockHungStreamWithoutContent(queryName: string) {
    vi.mocked(chatService.startStreamChatResponse).mockImplementation(
      async (_namespace, _input, _targetType, _targetName, options) => {
        const abortSignal = options?.abortSignal;
        async function* hung(): AsyncGenerator<Record<string, unknown>> {
          await new Promise<void>((_resolve, reject) => {
            if (abortSignal?.aborted) return reject(makeAbortError());
            abortSignal?.addEventListener(
              'abort',
              () => reject(makeAbortError()),
              { once: true },
            );
          });
        }
        return { queryName, chunks: hung() };
      },
    );
  }

  function mockTerminalPhase(phase: 'done' | 'error') {
    emitPhaseFromStream(phase);
  }

  it('shows the phase reported by the chunk stream without reading the query', async () => {
    let release!: () => void;
    vi.mocked(chatService.startStreamChatResponse).mockImplementation(
      async (_namespace, _input, _targetType, _targetName, options) => {
        async function* chunks(): AsyncGenerator<Record<string, unknown>> {
          options?.onQueryPhase?.('provisioning');
          await new Promise<void>(resolve => {
            release = resolve;
          });
          yield {
            choices: [{ delta: { content: 'hi' }, finish_reason: 'stop' }],
          };
        }
        return { queryName: 'q-phase', chunks: chunks() };
      },
    );

    const { result } = renderHook(
      () => useChatSession({ name: 'test-agent', type: 'agent' }),
      { wrapper: createWrapper() },
    );
    let sending!: Promise<void>;
    act(() => {
      sending = result.current.sendMessage('hello');
    });

    await waitFor(() => {
      expect(result.current.processingPhase).toBe('provisioning');
    });
    expect(chatService.getQuery).not.toHaveBeenCalled();
    expect(chatService.getQueryResult).not.toHaveBeenCalled();

    await act(async () => {
      release();
      await sending;
    });
    expect(result.current.processingPhase).toBeUndefined();
  });

  it('renders the query result when a force-closed stream delivered no answer', async () => {
    mockHungStreamWithoutContent('q-no-content');
    mockTerminalPhase('done');
    vi.mocked(chatService.getQueryResult).mockResolvedValue({
      status: 'done',
      terminal: true,
      response: 'TASK_OBJECT_ARTIFACT',
      messages: [{ role: 'assistant', content: 'TASK_OBJECT_ARTIFACT' }],
    });

    const { result } = renderHook(
      () => useChatSession({ name: 'test-agent', type: 'agent' }),
      { wrapper: createWrapper() },
    );
    await act(async () => {
      await result.current.sendMessage('please run s9-task-object');
    });

    expect(chatService.getQueryResult).toHaveBeenCalledWith(
      'default',
      'q-no-content',
    );
    expect(result.current.messages.at(-1)).toMatchObject({
      role: 'assistant',
      content: 'TASK_OBJECT_ARTIFACT',
    });
    expect(result.current.isProcessing).toBe(false);
  });

  it('does not fetch the query result when the stream delivered content', async () => {
    vi.mocked(chatService.startStreamChatResponse).mockResolvedValueOnce({
      queryName: 'q-with-content',
      chunks: toAsyncIterable([
        { choices: [{ delta: { content: 'hi' }, finish_reason: 'stop' }] },
      ]),
    });

    const { result } = renderHook(
      () => useChatSession({ name: 'test-agent', type: 'agent' }),
      { wrapper: createWrapper() },
    );
    await act(async () => {
      await result.current.sendMessage('hello');
    });

    expect(chatService.getQueryResult).not.toHaveBeenCalled();
  });

  it('shows the failure, not a recovered result, when the force-close phase is error', async () => {
    mockHungStreamWithoutContent('q-error');
    mockTerminalPhase('error');

    const { result } = renderHook(
      () => useChatSession({ name: 'test-agent', type: 'agent' }),
      { wrapper: createWrapper() },
    );
    await act(async () => {
      await result.current.sendMessage('hello');
    });

    expect(chatService.getQueryResult).not.toHaveBeenCalled();
    expect(result.current.messages.at(-1)).toMatchObject({
      role: 'assistant',
      content: 'Query failed',
      metadata: { status: 'failed' },
    });
  });

  it('does not fire chat_stream_force_closed on a clean stream completion', async () => {
    vi.mocked(chatService.startStreamChatResponse).mockResolvedValueOnce({
      queryName: 'q-clean',
      chunks: toAsyncIterable([
        { choices: [{ delta: { content: 'hi' }, finish_reason: 'stop' }] },
      ]),
    });
    // The stream ends on its own; the phase poll never reports terminal.

    const { result } = renderHook(
      () => useChatSession({ name: 'test-agent', type: 'agent' }),
      { wrapper: createWrapper() },
    );
    await act(async () => {
      await result.current.sendMessage('hello');
    });

    expect(vi.mocked(trackEvent)).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: 'chat_stream_force_closed' }),
    );
  });

});

describe('useChatSession - Resume after navigation (#3844)', () => {
  const CHAT_KEY = buildChatKey('default', 'agent', 'test-agent');

  type A2ATask = Awaited<ReturnType<typeof chatService.getA2ATask>>;
  type QueryDetail = Awaited<ReturnType<typeof chatService.getQuery>>;

  function seedChatSession(session: Record<string, unknown>) {
    globalThis.sessionStorage.setItem(
      'agent-chat-history',
      JSON.stringify({
        [CHAT_KEY]: { sessionId: 'chat-test-agent-abc', ...session },
      }),
    );
  }

  function storedActiveQueryName(): string | undefined {
    const stored = JSON.parse(
      globalThis.sessionStorage.getItem('agent-chat-history') || '{}',
    );
    return stored[CHAT_KEY]?.activeQueryName;
  }

  function renderChatSession() {
    return renderHook(
      () => useChatSession({ name: 'test-agent', type: 'agent' }),
      { wrapper: createWrapper() },
    );
  }

  function mockPendingApprovalTask() {
    vi.mocked(chatService.getQuery).mockResolvedValue({
      namespace: 'default',
      status: { phase: 'input-required', response: { a2a: { taskId: 't1' } } },
    } as unknown as QueryDetail);
    vi.mocked(chatService.getA2ATask).mockResolvedValue({
      agentRef: { name: 'test-agent' },
      status: {
        protocolMetadata: {
          toolCalls: JSON.stringify([
            {
              id: 'call-1',
              type: 'function',
              function: { name: 'write-file', arguments: '{}' },
            },
          ]),
          timeout: '5m',
        },
      },
    } as unknown as A2ATask);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetAllMocks();
    vi.mocked(agentsService.getByName).mockResolvedValue(null);
    vi.mocked(chatService.resolveMemoryNotice).mockResolvedValue({
      settled: true,
      notice: null,
    });
    globalThis.sessionStorage?.clear();
    globalThis.localStorage?.removeItem(CHAT_STREAMING_FEATURE_KEY);
  });

  it('does not log an error when the stream is aborted by leaving the page', async () => {
    vi.mocked(chatService.startStreamChatResponse).mockImplementationOnce(
      async (...args) => {
        const signal = args[4]?.abortSignal as AbortSignal;
        return {
          queryName: 'q-leave',
          chunks: (async function* (): AsyncGenerator<Record<string, unknown>> {
            yield { choices: [{ delta: { content: 'partial' } }] };
            await new Promise(resolve =>
              signal.addEventListener('abort', resolve),
            );
            throw makeAbortError();
          })(),
        };
      },
    );
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    const { result, unmount } = renderChatSession();
    let sending: Promise<void> | undefined;
    act(() => {
      sending = result.current.sendMessage('hello');
    });
    await waitFor(() => {
      expect(storedActiveQueryName()).toBe('q-leave');
    });

    unmount();
    await sending;

    expect(consoleError).not.toHaveBeenCalledWith(
      'Error sending message:',
      expect.anything(),
    );
    consoleError.mockRestore();
  });

  it('keeps the active query and aborts the stream when the panel unmounts mid-stream', async () => {
    let streamSignal: AbortSignal | undefined;
    vi.mocked(chatService.startStreamChatResponse).mockImplementationOnce(
      async (...args) => {
        const signal = args[4]?.abortSignal as AbortSignal;
        streamSignal = signal;
        return {
          queryName: 'q-running',
          chunks: (async function* (): AsyncGenerator<Record<string, unknown>> {
            yield { choices: [{ delta: { content: 'partial' } }] };
            await new Promise(resolve =>
              signal.addEventListener('abort', resolve),
            );
            throw makeAbortError();
          })(),
        };
      },
    );

    const { result, unmount } = renderChatSession();
    let sending: Promise<void> | undefined;
    act(() => {
      sending = result.current.sendMessage('hello');
    });

    await waitFor(() => {
      expect(storedActiveQueryName()).toBe('q-running');
    });

    unmount();
    await sending;

    expect(streamSignal?.aborted).toBe(true);
    expect(storedActiveQueryName()).toBe('q-running');
  });

  it('keeps the active query and writes no error when the page unloads mid-stream', async () => {
    let streamSignal: AbortSignal | undefined;
    vi.mocked(chatService.startStreamChatResponse).mockImplementationOnce(
      async (...args) => {
        const signal = args[4]?.abortSignal as AbortSignal;
        streamSignal = signal;
        return {
          queryName: 'q-reload',
          chunks: (async function* (): AsyncGenerator<Record<string, unknown>> {
            yield { choices: [{ delta: { content: 'partial' } }] };
            await new Promise(resolve =>
              signal.addEventListener('abort', resolve),
            );
            throw new TypeError('Failed to fetch');
          })(),
        };
      },
    );

    const { result } = renderChatSession();
    let sending: Promise<void> | undefined;
    act(() => {
      sending = result.current.sendMessage('hello');
    });

    await waitFor(() => {
      expect(storedActiveQueryName()).toBe('q-reload');
    });

    await act(async () => {
      globalThis.dispatchEvent(new Event('pagehide'));
      await sending;
    });

    expect(streamSignal?.aborted).toBe(true);
    expect(storedActiveQueryName()).toBe('q-reload');
    expect(
      result.current.messages.some(msg => msg.metadata?.status === 'failed'),
    ).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('keeps the active query and writes no error when the page unloads while polling', async () => {
    globalThis.localStorage.setItem(
      CHAT_STREAMING_FEATURE_KEY,
      JSON.stringify(false),
    );
    vi.mocked(chatService.submitChatQuery).mockResolvedValueOnce({
      name: 'q-poll-reload',
    } as Awaited<ReturnType<typeof chatService.submitChatQuery>>);
    let resolveResult: ((value: ChatResponse) => void) | undefined;
    vi.mocked(chatService.getQueryResult).mockImplementationOnce(
      () =>
        new Promise<ChatResponse>(resolve => {
          resolveResult = resolve;
        }),
    );

    const { result } = renderChatSession();
    let sending: Promise<void> | undefined;
    act(() => {
      sending = result.current.sendMessage('hello');
    });

    await waitFor(() => {
      expect(storedActiveQueryName()).toBe('q-poll-reload');
    });

    await act(async () => {
      globalThis.dispatchEvent(new Event('pagehide'));
      resolveResult?.({ status: 'error', terminal: true });
      await sending;
    });

    expect(storedActiveQueryName()).toBe('q-poll-reload');
    expect(result.current.messages).toEqual([
      { role: 'user', content: 'hello' },
    ]);
  });

  it('keeps the active query when the stream fails with a network error', async () => {
    vi.mocked(chatService.startStreamChatResponse).mockResolvedValueOnce({
      queryName: 'q-network',
      chunks: (async function* (): AsyncGenerator<Record<string, unknown>> {
        yield { choices: [{ delta: { content: 'partial' } }] };
        throw new TypeError('Failed to fetch');
      })(),
    });

    const { result } = renderChatSession();
    await act(async () => {
      await result.current.sendMessage('hello');
    });

    expect(
      result.current.messages.some(msg => msg.metadata?.status === 'failed'),
    ).toBe(true);
    expect(storedActiveQueryName()).toBe('q-network');
  });

  it('drops a stale active query before starting the next turn', async () => {
    vi.mocked(chatService.startStreamChatResponse).mockResolvedValueOnce({
      queryName: 'q-network',
      chunks: (async function* (): AsyncGenerator<Record<string, unknown>> {
        yield { choices: [{ delta: { content: 'partial' } }] };
        throw new TypeError('Failed to fetch');
      })(),
    });

    const { result } = renderChatSession();
    await act(async () => {
      await result.current.sendMessage('hello');
    });
    expect(storedActiveQueryName()).toBe('q-network');

    let activeAtSecondSend: string | undefined = 'unset';
    vi.mocked(chatService.startStreamChatResponse).mockImplementationOnce(
      async () => {
        activeAtSecondSend = storedActiveQueryName();
        return {
          queryName: 'q-next',
          chunks: toAsyncIterable([
            {
              choices: [
                { delta: { content: 'answer' }, finish_reason: 'stop' },
              ],
            },
          ]),
        };
      },
    );
    vi.mocked(chatService.getQuery).mockResolvedValue({
      status: { conversationId: 'conv-1' },
    } as unknown as QueryDetail);

    await act(async () => {
      await result.current.sendMessage('again');
    });

    expect(activeAtSecondSend).toBeUndefined();
    expect(storedActiveQueryName()).toBeUndefined();
  });

  it('writes no error when polling fails while the page unloads', async () => {
    globalThis.localStorage.setItem(
      CHAT_STREAMING_FEATURE_KEY,
      JSON.stringify(false),
    );
    vi.mocked(chatService.submitChatQuery).mockResolvedValueOnce({
      name: 'q-poll-throw',
    } as Awaited<ReturnType<typeof chatService.submitChatQuery>>);
    let rejectResult: ((reason: Error) => void) | undefined;
    vi.mocked(chatService.getQueryResult).mockImplementationOnce(
      () =>
        new Promise<ChatResponse>((_resolve, reject) => {
          rejectResult = reject;
        }),
    );
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    const { result } = renderChatSession();
    let sending: Promise<void> | undefined;
    act(() => {
      sending = result.current.sendMessage('hello');
    });

    await waitFor(() => {
      expect(storedActiveQueryName()).toBe('q-poll-throw');
    });

    await act(async () => {
      globalThis.dispatchEvent(new Event('pagehide'));
      rejectResult?.(new TypeError('Failed to fetch'));
      await sending;
    });

    expect(storedActiveQueryName()).toBe('q-poll-throw');
    expect(result.current.messages).toEqual([
      { role: 'user', content: 'hello' },
    ]);
    consoleError.mockRestore();
  });

  it('reports a polling failure that is not caused by leaving the page', async () => {
    globalThis.localStorage.setItem(
      CHAT_STREAMING_FEATURE_KEY,
      JSON.stringify(false),
    );
    vi.mocked(chatService.submitChatQuery).mockResolvedValueOnce({
      name: 'q-poll-error',
    } as Awaited<ReturnType<typeof chatService.submitChatQuery>>);
    vi.mocked(chatService.getQueryResult).mockRejectedValueOnce(
      new Error('boom'),
    );
    const consoleError = vi
      .spyOn(console, 'error')
      .mockImplementation(() => undefined);

    const { result } = renderChatSession();
    await act(async () => {
      await result.current.sendMessage('hello');
    });

    expect(result.current.messages).toEqual([
      { role: 'user', content: 'hello' },
      {
        role: 'assistant',
        content: 'Error while processing query',
        metadata: { status: 'failed', queryName: 'q-poll-error' },
      },
    ]);
    expect(storedActiveQueryName()).toBe('q-poll-error');
    consoleError.mockRestore();
  });

  it('does not create a broken session when the chat entry is gone', async () => {
    const store = createStore();
    vi.mocked(chatService.cancelQuery).mockResolvedValue(undefined as never);

    const { result } = renderHook(
      () => useChatSession({ name: 'test-agent', type: 'agent' }),
      { wrapper: createWrapper(store) },
    );

    await waitFor(() => {
      expect(store.get(chatHistoryAtom)[CHAT_KEY]).toBeDefined();
    });

    await act(async () => {
      store.set(chatHistoryAtom, {});
      await result.current.cancelQuery();
    });

    const session = store.get(chatHistoryAtom)[CHAT_KEY];
    expect(session?.sessionId).toBeDefined();
    expect(session?.activeQueryName).toBeUndefined();
  });

  it('keeps the active query when polling cannot reach the API', async () => {
    globalThis.localStorage.setItem(
      CHAT_STREAMING_FEATURE_KEY,
      JSON.stringify(false),
    );
    vi.mocked(chatService.submitChatQuery).mockResolvedValueOnce({
      name: 'q-poll-network',
    } as Awaited<ReturnType<typeof chatService.submitChatQuery>>);
    vi.mocked(chatService.getQueryResult).mockResolvedValueOnce({
      status: 'error',
      terminal: true,
      transportError: true,
    });
    vi.mocked(chatService.getQuery).mockResolvedValue(
      undefined as unknown as QueryDetail,
    );

    const { result } = renderChatSession();
    await act(async () => {
      await result.current.sendMessage('hello');
    });

    expect(storedActiveQueryName()).toBe('q-poll-network');
  });

  it('clears the active query when the turn completes', async () => {
    vi.mocked(chatService.startStreamChatResponse).mockResolvedValueOnce({
      queryName: 'q-done',
      chunks: toAsyncIterable([
        { choices: [{ delta: { content: 'answer' }, finish_reason: 'stop' }] },
      ]),
    });
    vi.mocked(chatService.getQuery).mockResolvedValue({
      status: { conversationId: 'conv-1' },
    } as unknown as QueryDetail);

    const { result } = renderChatSession();
    await act(async () => {
      await result.current.sendMessage('hello');
    });

    expect(storedActiveQueryName()).toBeUndefined();
  });

  it('does not poll on mount when there is no active query', async () => {
    seedChatSession({ messages: [{ role: 'user', content: 'hello' }] });

    renderChatSession();

    await act(async () => {
      await Promise.resolve();
    });
    expect(chatService.getQueryResult).not.toHaveBeenCalled();
  });

  it('shows a running query on mount and replaces the turn with its result', async () => {
    seedChatSession({
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'partial' },
      ],
      activeQueryName: 'q-running',
    });
    vi.mocked(chatService.getQueryResult)
      .mockResolvedValueOnce({ status: 'running', terminal: false })
      .mockResolvedValueOnce({
        status: 'done',
        terminal: true,
        messages: [{ role: 'assistant', content: 'final answer' }],
      });

    const { result } = renderChatSession();

    await waitFor(() => {
      expect(result.current.isProcessing).toBe(true);
      expect(result.current.processingPhase).toBe('running');
    });
    expect(chatService.getQueryResult).toHaveBeenCalledWith(
      'default',
      'q-running',
    );

    await waitFor(
      () => {
        expect(result.current.isProcessing).toBe(false);
      },
      { timeout: 3000 },
    );
    expect(result.current.messages).toEqual([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'final answer' },
    ]);
    expect(storedActiveQueryName()).toBeUndefined();
  });

  it('removes the error left by a reload while the query is still running', async () => {
    seedChatSession({
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'partial' },
        {
          role: 'assistant',
          content: 'Unable to connect to the ARK API.',
          metadata: { status: 'failed' },
        },
      ],
      activeQueryName: 'q-running',
    });
    vi.mocked(chatService.getQueryResult).mockResolvedValue({
      status: 'running',
      terminal: false,
    });

    const { result } = renderChatSession();

    await waitFor(() => {
      expect(result.current.isProcessing).toBe(true);
      expect(result.current.messages).toEqual([
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'partial' },
      ]);
    });
  });

  it('marks the turn as failed when the resumed query errored', async () => {
    seedChatSession({
      messages: [{ role: 'user', content: 'hello' }],
      activeQueryName: 'q-error',
    });
    vi.mocked(chatService.getQueryResult).mockResolvedValueOnce({
      status: 'error',
      terminal: true,
      response: 'boom',
    });

    const { result } = renderChatSession();

    await waitFor(() => {
      expect(result.current.messages).toEqual([
        { role: 'user', content: 'hello' },
        {
          role: 'assistant',
          content: 'boom',
          metadata: { status: 'failed', queryName: 'q-error' },
        },
      ]);
    });
    expect(result.current.isProcessing).toBe(false);
  });

  it('restores the approval card when the query is waiting for input', async () => {
    seedChatSession({
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: '' },
      ],
      activeQueryName: 'q-approval',
    });
    vi.mocked(chatService.getQueryResult).mockResolvedValueOnce({
      status: 'input-required',
      terminal: false,
    });
    mockPendingApprovalTask();

    const { result } = renderChatSession();

    await waitFor(() => {
      expect(result.current.messages).toHaveLength(2);
      expect(result.current.messages[1].approvalRequest?.taskId).toBe('t1');
    });
    expect(result.current.isProcessing).toBe(false);
    expect(chatService.getQuery).toHaveBeenCalledWith('default', 'q-approval');
    expect(chatService.getA2ATask).toHaveBeenCalledWith(
      'default',
      'a2a-task-t1',
    );
  });

  it('does not duplicate an approval card that is already shown', async () => {
    seedChatSession({
      messages: [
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
      ],
      activeQueryName: 'q-approval',
    });
    vi.mocked(chatService.getQueryResult).mockResolvedValueOnce({
      status: 'input-required',
      terminal: false,
    });
    mockPendingApprovalTask();

    const { result } = renderChatSession();

    await waitFor(() => {
      expect(chatService.getA2ATask).toHaveBeenCalled();
    });
    expect(result.current.messages).toHaveLength(2);
  });

  it('tells the user when an approved query no longer exists', async () => {
    seedChatSession({
      messages: [{ role: 'user', content: 'hello' }],
      activeQueryName: 'q-approval',
    });
    vi.mocked(chatService.getQueryResult)
      .mockResolvedValueOnce({ status: 'input-required', terminal: false })
      .mockResolvedValueOnce({
        status: 'unknown',
        terminal: true,
        notFound: true,
      });
    mockPendingApprovalTask();

    const { result } = renderChatSession();

    await waitFor(() => {
      expect(result.current.messages[1]?.approvalRequest?.taskId).toBe('t1');
    });

    await act(async () => {
      await result.current.pollAfterApproval();
    });

    expect(result.current.messages.at(-1)).toEqual({
      role: 'system',
      content: QUERY_NOT_FOUND_MESSAGE,
    });
    expect(storedActiveQueryName()).toBeUndefined();
  });

  it('lets a restored approval be followed through to the final answer', async () => {
    seedChatSession({
      messages: [{ role: 'user', content: 'hello' }],
      activeQueryName: 'q-approval',
    });
    vi.mocked(chatService.getQueryResult)
      .mockResolvedValueOnce({ status: 'input-required', terminal: false })
      .mockResolvedValueOnce({
        status: 'done',
        terminal: true,
        messages: [{ role: 'assistant', content: 'approved answer' }],
      });
    mockPendingApprovalTask();

    const { result } = renderChatSession();

    await waitFor(() => {
      expect(result.current.messages[1]?.approvalRequest?.taskId).toBe('t1');
    });

    await act(async () => {
      await result.current.pollAfterApproval();
    });

    expect(result.current.messages).toEqual([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'approved answer' },
    ]);
    expect(storedActiveQueryName()).toBeUndefined();
  });

  describe('polling and fallback paths', () => {
    function disableStreaming() {
      globalThis.localStorage.setItem(
        CHAT_STREAMING_FEATURE_KEY,
        JSON.stringify(false),
      );
    }

    function silenceConsoleError() {
      return vi.spyOn(console, 'error').mockImplementation(() => undefined);
    }

    it('reports a non-Error failure with a generic message', async () => {
      vi.mocked(chatService.startStreamChatResponse).mockRejectedValueOnce(
        'boom',
      );
      const consoleError = silenceConsoleError();

      const { result } = renderChatSession();
      await act(async () => {
        await result.current.sendMessage('hello');
      });

      expect(result.current.error).toBe('Failed to send message');
      expect(result.current.messages.at(-1)).toEqual({
        role: 'assistant',
        content: 'Failed to send message',
        metadata: { status: 'failed' },
      });
      consoleError.mockRestore();
    });

    it('keeps polling a running query and stores its conversation', async () => {
      disableStreaming();
      vi.mocked(chatService.submitChatQuery).mockResolvedValueOnce({
        name: 'q-poll',
      } as Awaited<ReturnType<typeof chatService.submitChatQuery>>);
      vi.mocked(chatService.getQueryResult)
        .mockResolvedValueOnce({ status: 'running', terminal: false })
        .mockResolvedValueOnce({
          status: 'done',
          terminal: true,
          response: 'answer',
        });
      vi.mocked(chatService.getQuery).mockResolvedValue({
        status: { conversationId: 'conv-poll' },
      } as unknown as QueryDetail);

      const { result } = renderChatSession();
      await act(async () => {
        await result.current.sendMessage('hello');
      });

      expect(chatService.getQueryResult).toHaveBeenCalledTimes(2);
      expect(chatService.getQuery).toHaveBeenCalledWith('default', 'q-poll');
      expect(result.current.messages).toEqual([
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'answer' },
      ]);
      const stored = JSON.parse(
        globalThis.sessionStorage.getItem('agent-chat-history') || '{}',
      );
      expect(stored[CHAT_KEY].conversationId).toBe('conv-poll');
    });

    it('adds nothing when a polled query finishes without an answer', async () => {
      disableStreaming();
      vi.mocked(chatService.submitChatQuery).mockResolvedValueOnce({
        name: 'q-empty',
      } as Awaited<ReturnType<typeof chatService.submitChatQuery>>);
      vi.mocked(chatService.getQueryResult).mockResolvedValueOnce({
        status: 'done',
        terminal: true,
      });
      vi.mocked(chatService.getQuery).mockResolvedValue(null);

      const { result } = renderChatSession();
      await act(async () => {
        await result.current.sendMessage('hello');
      });

      expect(result.current.messages).toEqual([
        { role: 'user', content: 'hello' },
      ]);
      expect(storedActiveQueryName()).toBeUndefined();
    });

    it('stops polling when the user cancels the query', async () => {
      disableStreaming();
      vi.mocked(chatService.submitChatQuery).mockResolvedValueOnce({
        name: 'q-cancel',
      } as Awaited<ReturnType<typeof chatService.submitChatQuery>>);
      vi.mocked(chatService.getQueryResult).mockResolvedValue({
        status: 'running',
        terminal: false,
      });
      vi.mocked(chatService.cancelQuery).mockResolvedValue(undefined as never);

      const { result } = renderChatSession();
      let sending: Promise<void> | undefined;
      act(() => {
        sending = result.current.sendMessage('hello');
      });
      await waitFor(() => {
        expect(chatService.getQueryResult).toHaveBeenCalled();
      });

      await act(async () => {
        await result.current.cancelQuery();
        await sending;
      });

      expect(chatService.cancelQuery).toHaveBeenCalledWith(
        'default',
        'q-cancel',
      );
      expect(result.current.isProcessing).toBe(false);
      expect(storedActiveQueryName()).toBeUndefined();
    });

    it.each([
      ['an Error', new Error('submit failed'), 'submit failed'],
      ['a non-Error value', 'nope', 'Failed to send message'],
    ])(
      'reports the polling fallback failing with %s',
      async (_label, failure, expected) => {
        vi.mocked(chatService.startStreamChatResponse).mockRejectedValueOnce(
          new BrokerUnavailableError('down', 503),
        );
        vi.mocked(chatService.submitChatQuery).mockRejectedValueOnce(failure);
        const consoleError = silenceConsoleError();

        const { result } = renderChatSession();
        await act(async () => {
          await result.current.sendMessage('hello');
        });

        expect(chatService.submitChatQuery).toHaveBeenCalled();
        expect(result.current.error).toBe(expected);
        expect(result.current.messages.at(-1)).toEqual({
          role: 'assistant',
          content: expected,
          metadata: { status: 'failed' },
        });
        consoleError.mockRestore();
      },
    );
  });

  describe('cascading approvals', () => {
    it('shows the next approval card when the query asks again', async () => {
      seedChatSession({
        messages: [{ role: 'user', content: 'hello' }],
        activeQueryName: 'q-approval',
      });
      vi.mocked(chatService.getQueryResult)
        .mockResolvedValueOnce({ status: 'input-required', terminal: false })
        .mockResolvedValueOnce({ status: 'input-required', terminal: false });
      mockPendingApprovalTask();

      const { result } = renderChatSession();
      await waitFor(() => {
        expect(result.current.messages[1]?.approvalRequest?.taskId).toBe('t1');
      });

      await act(async () => {
        await result.current.pollAfterApproval();
      });

      const cards = result.current.messages.filter(msg => msg.approvalRequest);
      expect(cards).toHaveLength(2);
      expect(result.current.isProcessing).toBe(false);
      expect(result.current.isWaitingForApprovalResponse).toBe(false);
    });

    it('keeps polling when the next approval is not ready yet', async () => {
      seedChatSession({
        messages: [{ role: 'user', content: 'hello' }],
        activeQueryName: 'q-approval',
      });
      vi.mocked(chatService.getQueryResult)
        .mockResolvedValueOnce({ status: 'input-required', terminal: false })
        .mockResolvedValueOnce({ status: 'input-required', terminal: false })
        .mockResolvedValueOnce({
          status: 'done',
          terminal: true,
          messages: [{ role: 'assistant', content: 'approved answer' }],
        });
      mockPendingApprovalTask();

      const { result } = renderChatSession();
      await waitFor(() => {
        expect(result.current.messages[1]?.approvalRequest?.taskId).toBe('t1');
      });
      vi.mocked(chatService.getQuery).mockResolvedValueOnce({
        status: { phase: 'input-required' },
      } as unknown as QueryDetail);

      await act(async () => {
        await result.current.pollAfterApproval();
      });

      expect(result.current.messages).toEqual([
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'approved answer' },
      ]);
    }, 10000);
  });

  describe('when the chat entry disappears', () => {
    function renderWithStore() {
      const store = createStore();
      const view = renderHook(
        () => useChatSession({ name: 'test-agent', type: 'agent' }),
        { wrapper: createWrapper(store) },
      );
      return { store, ...view };
    }

    it('drops the token usage of a turn whose chat entry is gone', async () => {
      const { store, result } = renderWithStore();
      await waitFor(() => {
        expect(store.get(chatHistoryAtom)[CHAT_KEY]).toBeDefined();
      });
      vi.mocked(chatService.startStreamChatResponse).mockResolvedValueOnce({
        queryName: 'q-usage',
        chunks: (async function* (): AsyncGenerator<Record<string, unknown>> {
          yield {
            id: 'chatcmpl-final',
            choices: [],
            ark: {
              completedQuery: {
                status: {
                  phase: 'done',
                  tokenUsage: { promptTokens: 1, completionTokens: 1 },
                },
              },
            },
          };
          store.set(chatHistoryAtom, {});
        })(),
      });
      vi.mocked(chatService.getQuery).mockResolvedValue(null);

      await act(async () => {
        await result.current.sendMessage('hello');
      });

      expect(
        store.get(chatHistoryAtom)[CHAT_KEY]?.messageTokenUsage,
      ).toBeUndefined();
    });

    it('restores an approval even when the chat entry is gone', async () => {
      seedChatSession({
        messages: [{ role: 'user', content: 'hello' }],
        activeQueryName: 'q-approval',
      });
      vi.mocked(chatService.getQueryResult).mockResolvedValueOnce({
        status: 'input-required',
        terminal: false,
      });
      mockPendingApprovalTask();
      const { store, result } = renderWithStore();
      vi.mocked(chatService.getA2ATask).mockImplementationOnce(async () => {
        store.set(chatHistoryAtom, {});
        return {
          status: {
            protocolMetadata: {
              toolCalls: JSON.stringify([
                {
                  id: 'call-1',
                  type: 'function',
                  function: { name: 'write-file', arguments: '{}' },
                },
              ]),
            },
          },
        } as unknown as A2ATask;
      });

      await waitFor(() => {
        expect(chatService.getA2ATask).toHaveBeenCalled();
      });
      await waitFor(() => {
        expect(result.current.isProcessing).toBe(false);
      });
    });
  });
});

describe('useChatSession - Namespace switch during a running query (#3999)', () => {
  const KEY_A = buildChatKey('ns-a', 'agent', 'test-agent');
  const KEY_B = buildChatKey('ns-b', 'agent', 'test-agent');

  function storedSession(key: string): Record<string, unknown> | undefined {
    const stored = JSON.parse(
      globalThis.sessionStorage.getItem('agent-chat-history') || '{}',
    );
    return stored[key];
  }

  function seedRunningQuery(key: string, queryName: string) {
    globalThis.sessionStorage.setItem(
      'agent-chat-history',
      JSON.stringify({
        [key]: {
          sessionId: 'chat-test-agent-abc',
          messages: [{ role: 'user', content: 'hello' }],
          activeQueryName: queryName,
        },
      }),
    );
  }

  function mockQueryLivesIn(namespace: string, queryName: string) {
    vi.mocked(chatService.getQueryResult).mockImplementation(
      async (ns: string, name: string): Promise<ChatResponse> => {
        if (ns !== namespace || name !== queryName) {
          return { status: 'unknown', terminal: true, notFound: true };
        }
        return { status: 'running', terminal: false };
      },
    );
  }

  function finishQuery(namespace: string, queryName: string) {
    vi.mocked(chatService.getQueryResult).mockImplementation(
      async (ns: string, name: string): Promise<ChatResponse> => {
        if (ns !== namespace || name !== queryName) {
          return { status: 'unknown', terminal: true, notFound: true };
        }
        return {
          status: 'done',
          terminal: true,
          messages: [{ role: 'assistant', content: 'final answer' }],
        };
      },
    );
  }

  function requestedNamespaces(): string[] {
    return vi.mocked(chatService.getQueryResult).mock.calls.map(([ns]) => ns);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetAllMocks();
    vi.mocked(agentsService.getByName).mockResolvedValue(null);
    vi.mocked(chatService.resolveMemoryNotice).mockResolvedValue({
      settled: true,
      notice: null,
    });
    globalThis.sessionStorage?.clear();
    globalThis.localStorage?.removeItem(CHAT_STREAMING_FEATURE_KEY);
    namespaceState.namespace = 'default';
  });

  afterEach(() => {
    namespaceState.namespace = 'default';
  });

  it.each([
    ['ns-a', 'ns-b', 'q-in-a'],
    ['ns-b', 'ns-a', 'q-in-b'],
  ])(
    'resumes a query only in %s, where it was created, when the chat remounts in %s',
    async (home, other, queryName) => {
      const homeKey = buildChatKey(home, 'agent', 'test-agent');
      seedRunningQuery(homeKey, queryName);
      mockQueryLivesIn(home, queryName);

      namespaceState.namespace = home;
      const first = renderHook(
        () => useChatSession({ name: 'test-agent', type: 'agent' }),
        { wrapper: createWrapper() },
      );
      await waitFor(() => {
        expect(chatService.getQueryResult).toHaveBeenCalledWith(
          home,
          queryName,
        );
      });
      first.unmount();

      namespaceState.namespace = other;
      const inOther = renderHook(
        () => useChatSession({ name: 'test-agent', type: 'agent' }),
        { wrapper: createWrapper() },
      );
      await act(async () => {
        await new Promise(resolve => setTimeout(resolve, 50));
      });
      expect(inOther.result.current.messages).toEqual([]);
      expect(inOther.result.current.isProcessing).toBe(false);
      inOther.unmount();

      finishQuery(home, queryName);
      namespaceState.namespace = home;
      const back = renderHook(
        () => useChatSession({ name: 'test-agent', type: 'agent' }),
        { wrapper: createWrapper() },
      );
      await waitFor(
        () => {
          expect(back.result.current.messages).toEqual([
            { role: 'user', content: 'hello' },
            { role: 'assistant', content: 'final answer' },
          ]);
        },
        { timeout: 3000 },
      );
      expect(requestedNamespaces()).not.toContain(other);
      expect(back.result.current.isProcessing).toBe(false);
      expect(storedSession(homeKey)?.activeQueryName).toBeUndefined();
    },
  );

  it('resumes the query when a mounted chat switches to a cached namespace and back', async () => {
    seedRunningQuery(KEY_A, 'q-in-a');
    mockQueryLivesIn('ns-a', 'q-in-a');
    namespaceState.namespace = 'ns-a';

    const view = renderHook(
      () => useChatSession({ name: 'test-agent', type: 'agent' }),
      { wrapper: createWrapper() },
    );
    await waitFor(() => {
      expect(view.result.current.isProcessing).toBe(true);
    });

    namespaceState.namespace = 'ns-b';
    view.rerender();
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 1200));
    });
    expect(requestedNamespaces()).not.toContain('ns-b');
    expect(view.result.current.messages).toEqual([]);
    expect(view.result.current.isProcessing).toBe(false);
    expect(storedSession(KEY_A)?.activeQueryName).toBe('q-in-a');

    finishQuery('ns-a', 'q-in-a');
    namespaceState.namespace = 'ns-a';
    view.rerender();
    await waitFor(
      () => {
        expect(view.result.current.messages).toEqual([
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'final answer' },
        ]);
      },
      { timeout: 3000 },
    );
    expect(view.result.current.isProcessing).toBe(false);
    expect(storedSession(KEY_A)?.activeQueryName).toBeUndefined();
  });

  it('resumes the query of the target chat when switching away from a busy chat', async () => {
    globalThis.sessionStorage.setItem(
      'agent-chat-history',
      JSON.stringify({
        [KEY_A]: {
          sessionId: 'chat-test-agent-a',
          messages: [{ role: 'user', content: 'question in a' }],
          activeQueryName: 'q-in-a',
        },
        [KEY_B]: {
          sessionId: 'chat-test-agent-b',
          messages: [{ role: 'user', content: 'question in b' }],
          activeQueryName: 'q-in-b',
        },
      }),
    );
    vi.mocked(chatService.getQueryResult).mockImplementation(
      async (ns: string, name: string): Promise<ChatResponse> => {
        if (ns === 'ns-b' && name === 'q-in-b') {
          return {
            status: 'done',
            terminal: true,
            messages: [{ role: 'assistant', content: 'answer in b' }],
          };
        }
        if (ns === 'ns-a' && name === 'q-in-a') {
          return { status: 'running', terminal: false };
        }
        return { status: 'unknown', terminal: true, notFound: true };
      },
    );
    namespaceState.namespace = 'ns-a';

    const view = renderHook(
      () => useChatSession({ name: 'test-agent', type: 'agent' }),
      { wrapper: createWrapper() },
    );
    await waitFor(() => {
      expect(view.result.current.isProcessing).toBe(true);
    });

    namespaceState.namespace = 'ns-b';
    view.rerender();

    await waitFor(
      () => {
        expect(view.result.current.messages).toEqual([
          { role: 'user', content: 'question in b' },
          { role: 'assistant', content: 'answer in b' },
        ]);
      },
      { timeout: 3000 },
    );
    expect(chatService.getQueryResult).toHaveBeenCalledWith('ns-b', 'q-in-b');
    expect(view.result.current.isProcessing).toBe(false);
    expect(storedSession(KEY_B)?.activeQueryName).toBeUndefined();
    expect(storedSession(KEY_A)?.activeQueryName).toBe('q-in-a');
  });

  it('keeps a separate chat for an agent of the same name in another namespace', async () => {
    seedRunningQuery(KEY_A, 'q-in-a');
    mockQueryLivesIn('ns-a', 'q-in-a');
    namespaceState.namespace = 'ns-b';

    const view = renderHook(
      () => useChatSession({ name: 'test-agent', type: 'agent' }),
      { wrapper: createWrapper() },
    );
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });

    expect(view.result.current.messages).toEqual([]);
    expect(view.result.current.sessionId).not.toBe('chat-test-agent-abc');
    expect(chatService.getQueryResult).not.toHaveBeenCalled();
    expect(storedSession(KEY_B)).toBeDefined();
    expect(storedSession(KEY_A)?.activeQueryName).toBe('q-in-a');
  });
});
