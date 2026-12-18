import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { apiClient } from '@/lib/api/client';
import { APIError } from '@/lib/api/errors';
import { BrokerUnavailableError, chatService } from '@/lib/services/chat';
import type {
  QueryDetailResponse,
  QueryListResponse,
} from '@/lib/services/chat';

// Mock the API client
vi.mock('@/lib/api/client', () => ({
  apiClient: {
    get: vi.fn(),
    post: vi.fn(),
    put: vi.fn(),
    delete: vi.fn(),
  },
}));

// Mock apiUrl with a non-empty base path so we can assert the chunk stream
// honours the tenant prefix (regression: raw fetch used to drop it).
vi.mock('@/lib/api/config', () => ({
  apiUrl: vi.fn((path: string) => `/tenant-a${path}`),
}));

// Mock crypto.randomUUID
Object.defineProperty(global, 'crypto', {
  value: {
    randomUUID: vi.fn(() => 'mock-uuid'),
  },
  writable: true,
});

describe('chatService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllTimers();
  });

  describe('createQuery', () => {
    it('should create query with normalized target types', async () => {
      const mockResponse: QueryDetailResponse = {
        name: 'test-query',
        input: 'Test input',
        target: { type: 'agent', name: 'agent1' },
        status: { phase: 'pending' },
      };

      vi.mocked(apiClient.post).mockResolvedValueOnce(mockResponse);

      const queryRequest = {
        name: 'test-query',
        input: 'Test input',
        target: { type: 'AGENT', name: 'agent1' },
      };

      const result = await chatService.createQuery('default', queryRequest);

      expect(apiClient.post).toHaveBeenCalledWith(
        `/api/v1/queries/`,
        {
          ...queryRequest,
          target: { type: 'agent', name: 'agent1' },
        },
        { params: { namespace: 'default' } },
      );
      expect(result).toEqual(mockResponse);
    });
  });

  describe('getQuery', () => {
    it('should fetch query by name', async () => {
      const mockQuery: QueryDetailResponse = {
        name: 'test-query',
        input: 'Test',
        status: { phase: 'done' },
      };

      vi.mocked(apiClient.get).mockResolvedValueOnce(mockQuery);

      const result = await chatService.getQuery('default', 'test-query');

      expect(apiClient.get).toHaveBeenCalledWith(`/api/v1/queries/test-query`, {
        params: { namespace: 'default' },
      });
      expect(result).toEqual(mockQuery);
    });

    it('should return null for 404 errors', async () => {
      const error = new APIError('Not found', 404);
      vi.mocked(apiClient.get).mockRejectedValueOnce(error);

      const result = await chatService.getQuery('default', 'non-existent');

      expect(result).toBeNull();
    });
  });

  describe('submitChatQuery', () => {
    it('should create chat query with string input', async () => {
      const mockResponse: QueryDetailResponse = {
        name: 'chat-query-mock-uuid',
        input: 'Hello',
        target: { type: 'agent', name: 'test-agent' },
        status: { phase: 'pending' },
      };

      vi.mocked(apiClient.post).mockResolvedValueOnce(mockResponse);

      const result = await chatService.submitChatQuery(
        'default',
        'Hello',
        'agent',
        'test-agent',
        {
          sessionId: 'session-123',
        },
      );

      expect(apiClient.post).toHaveBeenCalledWith(
        `/api/v1/queries/`,
        expect.objectContaining({
          name: 'chat-query-mock-uuid',
          type: 'user',
          input: 'Hello',
          target: { type: 'agent', name: 'test-agent' },
          sessionId: 'session-123',
        }),
        { params: { namespace: 'default' } },
      );
      expect(result).toEqual(mockResponse);
    });

    it('should not add metadata annotations for a standard chat query', async () => {
      const mockResponse: QueryDetailResponse = {
        name: 'chat-query-mock-uuid',
        input: 'Hello',
        target: { type: 'agent', name: 'test-agent' },
        status: { phase: 'pending' },
      };

      vi.mocked(apiClient.post).mockResolvedValueOnce(mockResponse);

      const result = await chatService.submitChatQuery(
        'default',
        'Hello',
        'agent',
        'test-agent',
        {
          sessionId: 'session-123',
        },
      );

      const callArgs = vi.mocked(apiClient.post).mock.calls[0][1] as Record<
        string,
        unknown
      >;
      expect(callArgs.metadata).toBeUndefined();
      expect(result).toEqual(mockResponse);
    });

    it('should forward annotations as query metadata when provided', async () => {
      vi.mocked(apiClient.post).mockResolvedValueOnce({
        name: 'chat-query-mock-uuid',
      });

      await chatService.submitChatQuery(
        'default',
        'Hello',
        'agent',
        'test-agent',
        {
          sessionId: 'session-123',
          annotations: { 'example.com/key': 'value' },
        },
      );

      expect(apiClient.post).toHaveBeenCalledWith(
        `/api/v1/queries/`,
        expect.objectContaining({
          metadata: { annotations: { 'example.com/key': 'value' } },
        }),
        { params: { namespace: 'default' } },
      );
    });

    it('should forward parameters when provided', async () => {
      const mockResponse: QueryDetailResponse = {
        name: 'chat-query-mock-uuid',
        input: 'Hello',
        target: { type: 'agent', name: 'test-agent' },
        status: { phase: 'pending' },
      };

      vi.mocked(apiClient.post).mockResolvedValueOnce(mockResponse);

      await chatService.submitChatQuery(
        'default',
        'Hello',
        'agent',
        'test-agent',
        {
          sessionId: 'session-123',
          parameters: [{ name: 'agent_name', value: 'Alice' }],
        },
      );

      expect(apiClient.post).toHaveBeenCalledWith(
        `/api/v1/queries/`,
        expect.objectContaining({
          parameters: [{ name: 'agent_name', value: 'Alice' }],
        }),
        { params: { namespace: 'default' } },
      );
    });

    it('should omit parameters when none are provided', async () => {
      const mockResponse: QueryDetailResponse = {
        name: 'chat-query-mock-uuid',
        input: 'Hello',
        target: { type: 'agent', name: 'test-agent' },
        status: { phase: 'pending' },
      };

      vi.mocked(apiClient.post).mockResolvedValueOnce(mockResponse);

      await chatService.submitChatQuery(
        'default',
        'Hello',
        'agent',
        'test-agent',
      );

      const callArgs = vi.mocked(apiClient.post).mock.calls[0][1] as Record<
        string,
        unknown
      >;
      expect(callArgs.parameters).toBeUndefined();
    });

    const mcpOverride = {
      resourceType: 'mcpserver',
      labelSelector: { matchLabels: { 'ark.mckinsey.com/name': 'github' } },
      headers: [
        {
          name: 'Authorization',
          value: {
            valueFrom: {
              secretKeyRef: { name: 'u-0123456789abcdef-github', key: 'token' },
            },
          },
        },
      ],
    };

    it('should forward overrides when provided', async () => {
      vi.mocked(apiClient.post).mockResolvedValueOnce({ name: 'q' });

      await chatService.submitChatQuery('default', 'Hello', 'agent', 'a', {
        overrides: [mcpOverride],
      });

      expect(apiClient.post).toHaveBeenCalledWith(
        `/api/v1/queries/`,
        expect.objectContaining({ overrides: [mcpOverride] }),
        { params: { namespace: 'default' } },
      );
    });

    it.each([
      ['absent', {}],
      ['empty', { overrides: [] }],
    ])('should omit overrides when they are %s', async (_label, options) => {
      vi.mocked(apiClient.post).mockResolvedValueOnce({ name: 'q' });

      await chatService.submitChatQuery(
        'default',
        'Hello',
        'agent',
        'a',
        options,
      );

      expect(vi.mocked(apiClient.post).mock.calls[0][1]).not.toHaveProperty(
        'overrides',
      );
    });

    it('should forward overrides and parameters from the streaming entry point', async () => {
      vi.mocked(apiClient.post).mockResolvedValueOnce({ name: 'q' });
      const controller = new AbortController();
      globalThis.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        body: {
          getReader: () => ({
            read: vi.fn().mockResolvedValueOnce({ done: true }),
            cancel: vi.fn().mockResolvedValue(undefined),
          }),
        },
      });

      const { chunks } = await chatService.startStreamChatResponse(
        'default',
        'Hello',
        'agent',
        'a',
        {
          abortSignal: controller.signal,
          parameters: [{ name: 'p', value: 'v' }],
          overrides: [mcpOverride],
        },
      );
      const received = [];
      for await (const chunk of chunks) {
        received.push(chunk);
      }
      expect(received).toEqual([]);

      const body = vi.mocked(apiClient.post).mock.calls[0][1];
      expect(body).toMatchObject({
        parameters: [{ name: 'p', value: 'v' }],
        overrides: [mcpOverride],
      });
      expect(body).not.toHaveProperty('abortSignal');
      expect(globalThis.fetch).toHaveBeenCalledWith(expect.any(String), {
        signal: controller.signal,
      });
    });
  });

  describe('getQueryResult', () => {
    const toolTrace = [
      { role: 'assistant', content: '', tool_calls: [{ id: 'call-1' }] },
      { role: 'tool', tool_call_id: 'call-1', content: 'result' },
      { role: 'assistant', content: 'answer' },
    ];

    it('reads the messages of a finished query from its trace', async () => {
      vi.mocked(apiClient.get)
        .mockResolvedValueOnce({
          name: 'q1',
          status: {
            phase: 'done',
            response: { content: 'answer', raw: '[]' },
          },
        })
        .mockResolvedValueOnce({
          name: 'q1',
          namespace: 'team-a',
          source: 'broker',
          complete: true,
          messages: toolTrace,
        });

      const result = await chatService.getQueryResult('team-a', 'q1');

      expect(apiClient.get).toHaveBeenLastCalledWith(
        '/api/v1/queries/q1/trace',
        { params: { namespace: 'team-a' } },
      );
      expect(result.messages).toEqual(toolTrace);
      expect(result.response).toBe('answer');
    });

    it('falls back to the status messages when the trace cannot be read', async () => {
      vi.mocked(apiClient.get)
        .mockResolvedValueOnce({
          name: 'q1',
          status: {
            phase: 'done',
            response: { content: 'answer', raw: JSON.stringify(toolTrace) },
          },
        })
        .mockRejectedValueOnce(new APIError('Not found', 404));

      const result = await chatService.getQueryResult('team-a', 'q1');

      expect(result.messages).toEqual(toolTrace);
    });

    it('ignores a status raw that is not a message list', async () => {
      vi.mocked(apiClient.get)
        .mockResolvedValueOnce({
          name: 'q1',
          status: { phase: 'done', response: { content: 'answer', raw: '{}' } },
        })
        .mockRejectedValueOnce(new APIError('Not found', 404));

      const result = await chatService.getQueryResult('team-a', 'q1');

      expect(result.messages).toBeUndefined();
      expect(result.response).toBe('answer');
    });

    it('ignores a status raw that is not valid JSON', async () => {
      const consoleError = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});
      vi.mocked(apiClient.get)
        .mockResolvedValueOnce({
          name: 'q1',
          status: {
            phase: 'done',
            response: { content: 'answer', raw: 'not json' },
          },
        })
        .mockRejectedValueOnce(new APIError('Not found', 404));

      const result = await chatService.getQueryResult('team-a', 'q1');

      expect(result.messages).toBeUndefined();
      expect(result.response).toBe('answer');
      expect(consoleError).toHaveBeenCalledWith(
        'Failed to parse raw messages:',
        expect.any(SyntaxError),
      );
      consoleError.mockRestore();
    });

    it('does not read the trace of a query that failed', async () => {
      vi.mocked(apiClient.get).mockResolvedValueOnce({
        name: 'q1',
        status: { phase: 'error', response: { content: 'boom' } },
      });

      await chatService.getQueryResult('team-a', 'q1');

      expect(apiClient.get).toHaveBeenCalledTimes(1);
    });

    it('does not read the trace of a query that is still running', async () => {
      vi.mocked(apiClient.get).mockResolvedValueOnce({
        name: 'q1',
        status: { phase: 'running' },
      });

      await chatService.getQueryResult('team-a', 'q1');

      expect(apiClient.get).toHaveBeenCalledTimes(1);
    });

    it('reports a query that no longer exists', async () => {
      vi.mocked(apiClient.get).mockRejectedValueOnce(
        new APIError('Not found', 404),
      );

      const result = await chatService.getQueryResult('default', 'gone');

      expect(apiClient.get).toHaveBeenCalledWith('/api/v1/queries/gone', {
        params: { namespace: 'default' },
      });
      expect(result).toEqual({
        status: 'unknown',
        terminal: true,
        notFound: true,
      });
    });

    it('keeps waiting on a query that has no status yet', async () => {
      vi.mocked(apiClient.get).mockResolvedValueOnce({ name: 'new-query' });

      const result = await chatService.getQueryResult('default', 'new-query');

      expect(result).toEqual({ status: 'unknown', terminal: false });
    });

    it('should return terminal status for completed query', async () => {
      const mockQuery: QueryDetailResponse = {
        name: 'test-query',
        input: 'Test',
        status: {
          phase: 'done',
          response: { content: 'Query completed successfully' },
        },
      };

      vi.mocked(apiClient.get).mockResolvedValueOnce(mockQuery);

      const result = await chatService.getQueryResult('default', 'test-query');

      expect(result).toEqual({
        status: 'done',
        terminal: true,
        response: 'Query completed successfully',
      });
    });

    it('should return non-terminal status for running query', async () => {
      const mockQuery: QueryDetailResponse = {
        name: 'test-query',
        input: 'Test',
        status: {
          phase: 'running',
        },
      };

      vi.mocked(apiClient.get).mockResolvedValueOnce(mockQuery);

      const result = await chatService.getQueryResult('default', 'test-query');

      expect(result).toEqual({
        status: 'running',
        terminal: false,
        response: 'No response',
      });
    });

    it('should return non-terminal status for queued query', async () => {
      const mockQuery: QueryDetailResponse = {
        name: 'test-query',
        input: 'Test',
        status: {
          phase: 'queued',
        },
      };

      vi.mocked(apiClient.get).mockResolvedValueOnce(mockQuery);

      const result = await chatService.getQueryResult('default', 'test-query');

      expect(result).toEqual({
        status: 'queued',
        terminal: false,
        response: 'No response',
      });
    });

    it('should handle unknown phase', async () => {
      const mockQuery: QueryDetailResponse = {
        name: 'test-query',
        input: 'Test',
        status: {
          phase: 'invalid-phase',
        },
      };

      vi.mocked(apiClient.get).mockResolvedValueOnce(mockQuery);

      const result = await chatService.getQueryResult('default', 'test-query');

      expect(result).toEqual({
        status: 'unknown',
        terminal: true,
        response: 'No response',
      });
    });

    it('should handle errors', async () => {
      vi.mocked(apiClient.get).mockRejectedValueOnce(
        new Error('Network error'),
      );

      const result = await chatService.getQueryResult('default', 'test-query');

      expect(result).toEqual({
        status: 'error',
        terminal: true,
        transportError: true,
      });
    });
  });

  describe('streamQueryStatus', () => {
    it('should poll query status until completed', async () => {
      vi.useFakeTimers();

      const mockStatuses = [
        { phase: 'pending' },
        { phase: 'running' },
        { phase: 'Completed' },
      ];

      let callCount = 0;
      vi.mocked(apiClient.get).mockImplementation(() => {
        const query: QueryDetailResponse = {
          name: 'test-query',
          input: 'Test',
          status: mockStatuses[callCount++],
        };
        return Promise.resolve(query);
      });

      const onUpdate = vi.fn();
      const stop = await chatService.streamQueryStatus(
        'default',
        'test-query',
        onUpdate,
        100,
      );

      // Advance timers to trigger polling
      await vi.advanceTimersByTimeAsync(250);

      expect(onUpdate).toHaveBeenCalledTimes(3);
      expect(onUpdate).toHaveBeenNthCalledWith(1, { phase: 'pending' });
      expect(onUpdate).toHaveBeenNthCalledWith(2, { phase: 'running' });
      expect(onUpdate).toHaveBeenNthCalledWith(3, { phase: 'Completed' });

      stop();
      vi.useRealTimers();
    });

    it('should handle polling errors', async () => {
      vi.useFakeTimers();

      vi.mocked(apiClient.get).mockRejectedValue(new Error('Network error'));

      const onUpdate = vi.fn();
      const consoleErrorSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});

      const stop = await chatService.streamQueryStatus(
        'default',
        'test-query',
        onUpdate,
        100,
      );

      await vi.advanceTimersByTimeAsync(150);

      expect(consoleErrorSpy).toHaveBeenCalledWith(
        'Error polling query status:',
        expect.any(Error),
      );
      expect(onUpdate).not.toHaveBeenCalled();

      stop();
      consoleErrorSpy.mockRestore();
      vi.useRealTimers();
    });

    it('should stop polling when stop function is called', async () => {
      vi.useFakeTimers();

      let callCount = 0;
      vi.mocked(apiClient.get).mockImplementation(() => {
        callCount++;
        return Promise.resolve({
          name: 'test-query',
          input: 'Test',
          status: { phase: 'running' },
        } as QueryDetailResponse);
      });

      const onUpdate = vi.fn();
      const stop = await chatService.streamQueryStatus(
        'default',
        'test-query',
        onUpdate,
        100,
      );

      await vi.advanceTimersByTimeAsync(150);
      expect(callCount).toBe(2);

      stop();

      await vi.advanceTimersByTimeAsync(200);
      expect(callCount).toBe(2); // No more calls after stop

      vi.useRealTimers();
    });
  });

  describe('getChatHistory', () => {
    it('should filter and sort chat queries', async () => {
      const mockListResponse: QueryListResponse = {
        items: [
          { name: 'other-query', input: 'Other', status: {} },
          { name: 'chat-query-1000', input: 'First', status: {} },
          { name: 'chat-query-2000', input: 'Second', status: {} },
          { name: 'chat-query-1500', input: 'Middle', status: {} },
        ],
      };

      vi.mocked(apiClient.get).mockResolvedValueOnce(mockListResponse);

      const result = await chatService.getChatHistory('default', 'session-123');

      expect(result).toHaveLength(3);
      expect(result[0].name).toBe('chat-query-1000');
      expect(result[1].name).toBe('chat-query-1500');
      expect(result[2].name).toBe('chat-query-2000');

      // Check that sessionId is added
      expect(result[0].sessionId).toBe('session-123');
    });
  });

  describe('listQueries', () => {
    it('should list all queries', async () => {
      const mockResponse: QueryListResponse = {
        items: [
          { name: 'query1', input: 'Test 1', status: {} },
          { name: 'query2', input: 'Test 2', status: {} },
        ],
      };

      vi.mocked(apiClient.get).mockResolvedValueOnce(mockResponse);

      const result = await chatService.listQueries('default');

      expect(apiClient.get).toHaveBeenCalledWith(`/api/v1/queries/`, {
        params: { namespace: 'default' },
      });
      expect(result).toEqual(mockResponse);
    });
  });

  describe('updateQuery', () => {
    it('should update query', async () => {
      const mockResponse: QueryDetailResponse = {
        name: 'test-query',
        input: 'Updated input',
        status: { phase: 'done' },
      };

      vi.mocked(apiClient.put).mockResolvedValueOnce(mockResponse);

      const updates = { input: 'Updated input' };
      const result = await chatService.updateQuery(
        'default',
        'test-query',
        updates,
      );

      expect(apiClient.put).toHaveBeenCalledWith(
        `/api/v1/queries/test-query`,
        updates,
        { params: { namespace: 'default' } },
      );
      expect(result).toEqual(mockResponse);
    });

    it('should return null for 404 errors', async () => {
      const error = new APIError('Not found', 404);
      vi.mocked(apiClient.put).mockRejectedValueOnce(error);

      const result = await chatService.updateQuery(
        'default',
        'non-existent',
        {},
      );

      expect(result).toBeNull();
    });
  });

  describe('deleteQuery', () => {
    it('should delete query and return true', async () => {
      vi.mocked(apiClient.delete).mockResolvedValueOnce(undefined);

      const result = await chatService.deleteQuery('default', 'test-query');

      expect(apiClient.delete).toHaveBeenCalledWith(
        `/api/v1/queries/test-query`,
        { params: { namespace: 'default' } },
      );
      expect(result).toBe(true);
    });

    it('should return false for 404 errors', async () => {
      const error = new APIError('Not found', 404);
      vi.mocked(apiClient.delete).mockRejectedValueOnce(error);

      const result = await chatService.deleteQuery('default', 'non-existent');

      expect(result).toBe(false);
    });
  });

  describe('parseSSEChunk', () => {
    it('should return null for [DONE] marker', () => {
      const sseLine = 'data: [DONE]';
      const result = chatService.parseSSEChunk(sseLine);

      expect(result).toBeNull();
    });

    it('should return null for empty lines', () => {
      expect(chatService.parseSSEChunk('')).toBeNull();
      expect(chatService.parseSSEChunk('   ')).toBeNull();
    });

    it('should return null for lines without data: prefix', () => {
      const result = chatService.parseSSEChunk('{"id":"test"}');
      expect(result).toBeNull();
    });

    it('should return null for invalid JSON', () => {
      const sseLine = 'data: {invalid json}';
      const result = chatService.parseSSEChunk(sseLine);

      expect(result).toBeNull();
    });

    it('should handle SSE lines with extra whitespace', () => {
      const sseLine = '  data:   {"id":"test"}  ';
      const result = chatService.parseSSEChunk(sseLine);

      expect(result).toEqual({ id: 'test' });
    });

    it('should parse valid SSE data line into JSON object', () => {
      const sseLine =
        'data: {"id":"chatcmpl-123","choices":[{"delta":{"content":"Hello"}}]}';
      const result = chatService.parseSSEChunk(sseLine);

      expect(result).toEqual({
        id: 'chatcmpl-123',
        choices: [{ delta: { content: 'Hello' } }],
      });
    });
  });

  describe('streamChatResponse', () => {
    it('should yield parsed chunks from SSE stream', async () => {
      const messages = [{ role: 'user' as const, content: 'Hello' }];
      const mockQueryResponse = {
        name: 'chat-query-mock-uuid',
        input: messages,
        target: { type: 'agent', name: 'test-agent' },
        status: { phase: 'pending' },
      } as unknown as QueryDetailResponse;

      // Mock the query creation
      vi.mocked(apiClient.post).mockResolvedValueOnce(mockQueryResponse);

      // Mock fetch for streaming response
      const mockSSEData = [
        'data: {"id":"1","choices":[{"delta":{"content":"Hello"}}]}\n\n',
        'data: {"id":"2","choices":[{"delta":{"content":" world"}}]}\n\n',
        'data: [DONE]\n\n',
      ].join('');

      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        body: {
          getReader: () => ({
            read: vi
              .fn()
              .mockResolvedValueOnce({
                done: false,
                value: new TextEncoder().encode(mockSSEData),
              })
              .mockResolvedValueOnce({ done: true }),
            cancel: vi.fn().mockResolvedValue(undefined),
          }),
        },
      });

      const chunks = [];
      for await (const chunk of chatService.streamChatResponse(
        'default',
        messages,
        'agent',
        'test-agent',
        {
          sessionId: 'session-123',
        },
      )) {
        chunks.push(chunk);
      }

      expect(chunks).toHaveLength(2);
      expect(chunks[0]).toEqual({
        id: '1',
        choices: [{ delta: { content: 'Hello' } }],
      });
      expect(chunks[1]).toEqual({
        id: '2',
        choices: [{ delta: { content: ' world' } }],
      });
    });

    it('should throw error when fetch fails', async () => {
      const messages = [{ role: 'user' as const, content: 'Hello' }];
      const mockQueryResponse: QueryDetailResponse = {
        name: 'chat-query-mock-uuid',
        input: messages,
        target: { type: 'agent', name: 'test-agent' },
        status: { phase: 'pending' },
      };

      vi.mocked(apiClient.post).mockResolvedValueOnce(mockQueryResponse);

      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: false,
        statusText: 'Internal Server Error',
      });

      const generator = chatService.streamChatResponse(
        'default',
        messages,
        'agent',
        'test-agent',
        {
          sessionId: 'session-123',
        },
      );

      await expect(generator.next()).rejects.toThrow(
        'Failed to connect to stream: Internal Server Error',
      );
    });

    it('should throw a BrokerUnavailableError with parsed code and fallback on a 503', async () => {
      const messages = [{ role: 'user' as const, content: 'Hello' }];
      const mockQueryResponse: QueryDetailResponse = {
        name: 'chat-query-mock-uuid',
        input: messages,
        target: { type: 'agent', name: 'test-agent' },
        status: { phase: 'pending' },
      };

      vi.mocked(apiClient.post).mockResolvedValueOnce(mockQueryResponse);

      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        json: async () => ({ code: 'broker_unavailable', fallback: 'poll' }),
      });

      const generator = chatService.streamChatResponse(
        'default',
        messages,
        'agent',
        'test-agent',
        {
          sessionId: 'session-123',
        },
      );

      let caught: unknown;
      try {
        await generator.next();
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(BrokerUnavailableError);
      const error = caught as BrokerUnavailableError;
      expect(error.status).toBe(503);
      expect(error.code).toBe('broker_unavailable');
      expect(error.fallback).toBe('poll');
      expect(error.queryName).toBe('chat-query-mock-uuid');
    });

    it('should throw a usable BrokerUnavailableError when the 503 body is not JSON', async () => {
      const messages = [{ role: 'user' as const, content: 'Hello' }];
      const mockQueryResponse: QueryDetailResponse = {
        name: 'chat-query-mock-uuid',
        input: messages,
        target: { type: 'agent', name: 'test-agent' },
        status: { phase: 'pending' },
      };

      vi.mocked(apiClient.post).mockResolvedValueOnce(mockQueryResponse);

      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        json: async () => {
          throw new Error('not json');
        },
      });

      const generator = chatService.streamChatResponse(
        'default',
        messages,
        'agent',
        'test-agent',
        {
          sessionId: 'session-123',
        },
      );

      let caught: unknown;
      try {
        await generator.next();
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(BrokerUnavailableError);
      const error = caught as BrokerUnavailableError;
      expect(error.status).toBe(503);
      expect(error.code).toBeUndefined();
      expect(error.fallback).toBeUndefined();
      expect(error.message).toBe(
        'Failed to connect to stream: Service Unavailable',
      );
    });

    it('should throw a generic Error on a non-503 stream failure', async () => {
      const messages = [{ role: 'user' as const, content: 'Hello' }];
      const mockQueryResponse: QueryDetailResponse = {
        name: 'chat-query-mock-uuid',
        input: messages,
        target: { type: 'agent', name: 'test-agent' },
        status: { phase: 'pending' },
      };

      vi.mocked(apiClient.post).mockResolvedValueOnce(mockQueryResponse);

      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        json: async () => ({ error: { message: 'boom' } }),
      });

      const generator = chatService.streamChatResponse(
        'default',
        messages,
        'agent',
        'test-agent',
        {
          sessionId: 'session-123',
        },
      );

      let caught: unknown;
      try {
        await generator.next();
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(Error);
      expect(caught).not.toBeInstanceOf(BrokerUnavailableError);
      expect((caught as Error).message).toBe(
        'Failed to connect to stream: Internal Server Error',
      );
    });

    it('should throw error when response has no body', async () => {
      const messages = [{ role: 'user' as const, content: 'Hello' }];
      const mockQueryResponse: QueryDetailResponse = {
        name: 'chat-query-mock-uuid',
        input: messages,
        target: { type: 'agent', name: 'test-agent' },
        status: { phase: 'pending' },
      };

      vi.mocked(apiClient.post).mockResolvedValueOnce(mockQueryResponse);

      global.fetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        body: null,
      });

      const generator = chatService.streamChatResponse(
        'default',
        messages,
        'agent',
        'test-agent',
        {
          sessionId: 'session-123',
        },
      );

      await expect(generator.next()).rejects.toThrow(
        'No response body available for streaming',
      );
    });

    it('prefixes the chunk stream URL with the tenant base path', async () => {
      const messages = [{ role: 'user' as const, content: 'Hello' }];
      const mockQueryResponse = {
        name: 'chat-query-mock-uuid',
        input: messages,
        target: { type: 'agent', name: 'test-agent' },
        status: { phase: 'pending' },
      } as unknown as QueryDetailResponse;

      vi.mocked(apiClient.post).mockResolvedValueOnce(mockQueryResponse);

      const fetchMock = vi.fn().mockResolvedValueOnce({
        ok: true,
        body: {
          getReader: () => ({
            read: vi.fn().mockResolvedValueOnce({ done: true }),
            cancel: vi.fn().mockResolvedValue(undefined),
          }),
        },
      });
      global.fetch = fetchMock;

      const generator = chatService.streamChatResponse(
        'default',
        messages,
        'agent',
        'test-agent',
        {
          sessionId: 'session-123',
        },
      );
      await generator.next();

      expect(fetchMock).toHaveBeenCalledWith(
        expect.stringMatching(/^\/tenant-a\/api\/v1\/broker\/chunks\?/),
        expect.anything(),
      );
    });
  });
});
