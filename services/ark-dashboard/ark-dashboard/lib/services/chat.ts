import { trackEvent } from '@/lib/analytics/singleton';
import { hashPromptSync } from '@/lib/analytics/utils';
import { apiClient } from '@/lib/api/client';
import { apiUrl } from '@/lib/api/config';
import { isNotFoundError } from '@/lib/api/errors';
import type { components } from '@/lib/api/generated/types';
import { a2aTasksService } from '@/lib/services/a2a-tasks';
import { queriesService } from '@/lib/services/queries';
import { generateUUID } from '@/lib/utils/uuid';

export type QueryParameter = components['schemas']['QueryParameter'];
export type QueryResponse = components['schemas']['QueryResponse'];
export type QueryDetailResponse = components['schemas']['QueryDetailResponse'];
export type QueryListResponse = components['schemas']['QueryListResponse'];
export type QueryCreateRequest = components['schemas']['QueryCreateRequest'];
export type QueryUpdateRequest = components['schemas']['QueryUpdateRequest'];
export type QueryOverride = NonNullable<
  QueryCreateRequest['overrides']
>[number];

export type ChatQueryOptions = {
  sessionId?: string;
  conversationId?: string;
  timeout?: string;
  parameters?: QueryParameter[];
  overrides?: QueryOverride[];
  annotations?: Record<string, string>;
};

export type ChatStreamOptions = ChatQueryOptions & {
  abortSignal?: AbortSignal;
};

// Define terminal status phases
type TerminalQueryStatusPhase =
  | 'done'
  | 'error'
  | 'cancelled'
  | 'canceled'
  | 'unknown';

// Define non-terminal status phases
type NonTerminalQueryStatusPhase =
  | 'pending'
  | 'provisioning'
  | 'running'
  | 'queued'
  | 'input-required';

// Combined query status phase type
type QueryStatusPhase = TerminalQueryStatusPhase | NonTerminalQueryStatusPhase;

// Constants for runtime checks
const TERMINAL_QUERY_STATUS_PHASES: readonly TerminalQueryStatusPhase[] = [
  'done',
  'error',
  'cancelled',
  'canceled',
  'unknown',
] as const;
export const NON_TERMINAL_QUERY_STATUS_PHASES: readonly NonTerminalQueryStatusPhase[] =
  ['pending', 'provisioning', 'running', 'queued', 'input-required'] as const;
const QUERY_STATUS_PHASES: readonly QueryStatusPhase[] = [
  ...TERMINAL_QUERY_STATUS_PHASES,
  ...NON_TERMINAL_QUERY_STATUS_PHASES,
] as const;

function parseResultMessages(
  raw: string | undefined,
): ChatResponse['messages'] {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? (parsed as ChatResponse['messages'])
      : undefined;
  } catch (error) {
    console.error('Failed to parse raw messages:', error);
    return undefined;
  }
}

const MEMORY_NOTICE_POLL_ATTEMPTS = 6;
const MEMORY_NOTICE_POLL_INTERVAL_MS = 500;

type QueryStatusWithPhase = {
  phase: string;
  response?: {
    content: string;
    raw?: string;
  };
  conditions?: Array<{
    type?: string;
    status?: string;
    message?: string;
  }>;
};

// The controller writes both memory conditions on every query whose dispatch
// completes, carrying Status "False" and a reassuring message on the healthy
// path. Their presence therefore says nothing; only Status "True" reports a
// problem. A query that failed before dispatch carries neither.
export const MEMORY_CONDITION_TYPES = [
  'MemoryUnavailable',
  'MemoryDegraded',
] as const;

export type MemoryConditionType = (typeof MEMORY_CONDITION_TYPES)[number];

export type MemoryNotice = {
  type: MemoryConditionType;
  message: string;
};

/**
 * The outcome of asking a query what it recorded about memory. `settled` false
 * means the question could not be answered — never that the answer was "no
 * problem". Callers must leave what they are showing untouched in that case,
 * or a slow status write silently clears a notice that is still true.
 */
export type MemoryNoticeLookup = {
  settled: boolean;
  notice: MemoryNotice | null;
};

const MEMORY_LOOKUP_UNSETTLED: MemoryNoticeLookup = {
  settled: false,
  notice: null,
};

const MEMORY_NOTICE_FALLBACK_MESSAGE: Record<MemoryConditionType, string> = {
  MemoryUnavailable:
    'No memory backend was reachable, so this query ran without conversation history.',
  MemoryDegraded:
    'Reading conversation history from the memory backend failed, so this query ran without prior context.',
};

/**
 * Whether a query's status carries the controller's memory verdict at all.
 *
 * Both conditions are written by the same update that writes the terminal
 * phase, so their presence — not the phase string — is the precise signal that
 * there is an answer to read. A query that failed before dispatch is terminal
 * and carries neither, and that says nothing about memory: reporting it as
 * healthy would clear a notice that is still true.
 */
export function hasMemoryCondition(status: unknown): boolean {
  if (!status || typeof status !== 'object') {
    return false;
  }
  const conditions = (status as QueryStatusWithPhase).conditions;
  if (!Array.isArray(conditions)) {
    return false;
  }
  return conditions.some(
    c =>
      c?.type !== undefined &&
      (MEMORY_CONDITION_TYPES as readonly string[]).includes(c.type),
  );
}

/**
 * Extract the memory problem a query's status reports, or null when it reports
 * none. MemoryUnavailable wins over MemoryDegraded: losing the backend
 * outright is the more useful thing to say. Only meaningful when
 * hasMemoryCondition is true.
 */
export function extractMemoryNotice(status: unknown): MemoryNotice | null {
  if (!status || typeof status !== 'object') {
    return null;
  }
  const conditions = (status as QueryStatusWithPhase).conditions;
  if (!Array.isArray(conditions)) {
    return null;
  }
  for (const type of MEMORY_CONDITION_TYPES) {
    const condition = conditions.find(c => c?.type === type);
    if (condition?.status !== 'True') {
      continue;
    }
    return {
      type,
      message:
        condition.message?.trim() || MEMORY_NOTICE_FALLBACK_MESSAGE[type],
    };
  }
  return null;
}

// Type guard for checking if a phase is terminal
function isTerminalPhase(
  phase: QueryStatusPhase,
): phase is TerminalQueryStatusPhase {
  return (TERMINAL_QUERY_STATUS_PHASES as readonly string[]).includes(phase);
}

// Type guard for checking if a string is a valid query status phase
function isValidQueryStatusPhase(phase: string): phase is QueryStatusPhase {
  return (QUERY_STATUS_PHASES as readonly string[]).includes(phase);
}

// Returns the query's terminal phase if it has reached one, else null. Keeps
// streamQueryStatus's poll loop flat.
function detectTerminalPhase(
  status: QueryDetailResponse['status'],
): QueryStatusPhase | null {
  if (!status || typeof status !== 'object' || !('phase' in status)) {
    return null;
  }
  const phase = (status as QueryStatusWithPhase).phase;
  const validatedPhase: QueryStatusPhase = isValidQueryStatusPhase(phase)
    ? phase
    : 'unknown';
  return isTerminalPhase(validatedPhase) ? validatedPhase : null;
}

export type ChatResponse = {
  status: QueryStatusPhase;
  terminal: boolean;
  transportError?: boolean;
  notFound?: boolean;
  response?: string;
  memoryLookup?: MemoryNoticeLookup;
  messages?: Array<{
    role: string;
    content?: string;
    name?: string;
    tool_calls?: Array<{
      id: string;
      type: string;
      function: { name: string; arguments: string };
    }>;
    tool_call_id?: string;
  }>;
};

export type ChatMessage = {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp: Date;
  queryId?: string;
};

export class BrokerUnavailableError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
    public fallback?: string,
    public queryName?: string,
  ) {
    super(message);
    this.name = 'BrokerUnavailableError';
  }
}

export function isBrokerUnavailableError(
  err: unknown,
): err is BrokerUnavailableError {
  return (
    err instanceof BrokerUnavailableError &&
    err.status === 503 &&
    (err.code === undefined || err.code === 'broker_unavailable')
  );
}

export type ChatSession = {
  id: string;
  messages: ChatMessage[];
  queryResults?: QueryDetailResponse[];
  createdAt: Date;
  updatedAt: Date;
};

export const chatService = {
  async createQuery(
    namespace: string,
    query: QueryCreateRequest,
  ): Promise<QueryDetailResponse> {
    // Normalize target type to lowercase
    const normalizedQuery = {
      ...query,
      target: query.target
        ? {
            ...query.target,
            type: query.target.type?.toLowerCase(),
          }
        : undefined,
    };

    const response = await apiClient.post<QueryDetailResponse>(
      `/api/v1/queries/`,
      normalizedQuery,
      { params: { namespace } },
    );

    const inputContent =
      typeof query.input === 'string'
        ? query.input
        : JSON.stringify(query.input);

    trackEvent({
      name: 'query_executed',
      properties: {
        queryName: response.name,
        inputType: query.type,
        targetName: query.target?.name ?? '',
        targetType: query.target?.type ?? '',
        promptHash: hashPromptSync(inputContent),
      },
    });

    return response;
  },

  async getQuery(
    namespace: string,
    queryName: string,
  ): Promise<QueryDetailResponse | null> {
    try {
      return await apiClient.get<QueryDetailResponse>(
        `/api/v1/queries/${queryName}`,
        { params: { namespace } },
      );
    } catch (error) {
      if (isNotFoundError(error)) {
        return null;
      }
      throw error;
    }
  },

  async getA2ATask(namespace: string, taskId: string) {
    return await a2aTasksService.get(namespace, taskId);
  },

  async listQueries(namespace: string): Promise<QueryListResponse> {
    const response = await apiClient.get<QueryListResponse>(
      `/api/v1/queries/`,
      { params: { namespace } },
    );
    return response;
  },

  async updateQuery(
    namespace: string,
    queryName: string,
    updates: QueryUpdateRequest,
  ): Promise<QueryDetailResponse | null> {
    try {
      const response = await apiClient.put<QueryDetailResponse>(
        `/api/v1/queries/${queryName}`,
        updates,
        { params: { namespace } },
      );
      return response;
    } catch (error) {
      if (isNotFoundError(error)) {
        return null;
      }
      throw error;
    }
  },

  async deleteQuery(namespace: string, queryName: string): Promise<boolean> {
    try {
      await apiClient.delete(`/api/v1/queries/${queryName}`, {
        params: { namespace },
      });
      return true;
    } catch (error) {
      if (isNotFoundError(error)) {
        return false;
      }
      throw error;
    }
  },

  async submitChatQuery(
    namespace: string,
    input: string,
    targetType: string,
    targetName: string,
    options: ChatQueryOptions = {},
  ): Promise<QueryDetailResponse> {
    const {
      sessionId,
      conversationId,
      timeout,
      parameters,
      overrides,
      annotations,
    } = options;
    const queryRequest: QueryCreateRequest = {
      name: `chat-query-${generateUUID()}`,
      type: 'user',
      input,
      target: {
        type: targetType.toLowerCase(),
        name: targetName,
      },
      sessionId,
      conversationId,
      timeout,
      ...(parameters && parameters.length > 0 ? { parameters } : {}),
      ...(overrides && overrides.length > 0 ? { overrides } : {}),
      ...(annotations && Object.keys(annotations).length > 0
        ? { metadata: { annotations } }
        : {}),
    };

    return await this.createQuery(namespace, queryRequest);
  },

  async getChatHistory(
    namespace: string,
    sessionId: string,
  ): Promise<QueryDetailResponse[]> {
    const response = await this.listQueries(namespace);

    return response.items
      .filter(item => item.name.startsWith('chat-query-'))
      .map(
        item =>
          ({
            ...item,
            input: item.input,
            status: item.status,
            memory: undefined,
            parameters: undefined,
            selector: undefined,
            serviceAccount: undefined,
            sessionId: sessionId,
            target: undefined,
          }) as QueryDetailResponse,
      )
      .sort((a, b) => {
        const aTime = parseInt(a.name.split('-').pop() || '0');
        const bTime = parseInt(b.name.split('-').pop() || '0');
        return aTime - bTime;
      });
  },

  async getQueryMessages(
    namespace: string,
    queryName: string,
    raw: string | undefined,
  ): Promise<ChatResponse['messages']> {
    try {
      const trace = await queriesService.getTrace(namespace, queryName);
      return trace.messages as ChatResponse['messages'];
    } catch {
      return parseResultMessages(raw);
    }
  },

  async getQueryResult(
    namespace: string,
    queryName: string,
  ): Promise<ChatResponse> {
    try {
      const query = await this.getQuery(namespace, queryName);

      if (!query) {
        return { status: 'unknown', terminal: true, notFound: true };
      }
      if (!query.status) {
        return { status: 'unknown', terminal: false };
      }

      const status = query.status;
      if (typeof status === 'object' && 'phase' in status) {
        const statusWithPhase = status as QueryStatusWithPhase;
        const phase = statusWithPhase.phase;
        const response = statusWithPhase.response?.content || 'No response';

        const validatedPhase: QueryStatusPhase = isValidQueryStatusPhase(phase)
          ? phase
          : 'unknown';

        const messages =
          validatedPhase === 'done'
            ? await this.getQueryMessages(
                namespace,
                queryName,
                statusWithPhase.response?.raw,
              )
            : undefined;

        return {
          terminal: isTerminalPhase(validatedPhase),
          status: validatedPhase,
          response: response,
          messages: messages,
          // Only when the controller's verdict is actually on the object. An
          // absent key means "nothing to say", which the caller must not read
          // as "nothing wrong".
          ...(hasMemoryCondition(status)
            ? {
                memoryLookup: {
                  settled: true,
                  notice: extractMemoryNotice(status),
                },
              }
            : {}),
        };
      }

      return { status: 'unknown', terminal: true };
    } catch {
      return { status: 'error', terminal: true, transportError: true };
    }
  },

  /**
   * Poll a query until its memory verdict appears, then report it. The
   * streaming path needs this rather than reading the query once: the executor
   * closes the stream before the controller writes the terminal status, so the
   * conditions are not on the resource yet when the last chunk arrives. The
   * paths that already hold a terminal response read `memoryLookup` off it
   * instead.
   *
   * Returns an unsettled lookup when the budget runs out, when every read
   * failed, or when the query settled without a verdict. A transient error does
   * not end the attempts — one bad response inside the window must not be
   * reported as a clean bill of health.
   */
  async resolveMemoryNotice(
    namespace: string,
    queryName: string,
    attempts: number = MEMORY_NOTICE_POLL_ATTEMPTS,
    delayMs: number = MEMORY_NOTICE_POLL_INTERVAL_MS,
  ): Promise<MemoryNoticeLookup> {
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) {
        await new Promise(resolve => setTimeout(resolve, delayMs));
      }
      let status: QueryDetailResponse['status'];
      try {
        status = (await this.getQuery(namespace, queryName))?.status;
      } catch {
        continue;
      }
      if (hasMemoryCondition(status)) {
        return { settled: true, notice: extractMemoryNotice(status) };
      }
    }
    return MEMORY_LOOKUP_UNSETTLED;
  },

  async streamQueryStatus(
    namespace: string,
    queryName: string,
    onUpdate: (status: QueryDetailResponse['status']) => void,
    pollInterval: number = 1000,
    onTerminal?: (phase: QueryStatusPhase) => void,
  ): Promise<() => void> {
    let stopped = false;

    const poll = async () => {
      while (!stopped) {
        try {
          const query = await this.getQuery(namespace, queryName);
          // stop() may have fired while this poll was in flight; don't emit a
          // straggler update/terminal callback after the caller tore down.
          if (stopped) return;
          if (query?.status) {
            onUpdate(query.status);
            const terminalPhase = detectTerminalPhase(query.status);
            if (terminalPhase) {
              stopped = true;
              onTerminal?.(terminalPhase);
              break;
            }
          }
        } catch (error) {
          console.error('Error polling query status:', error);
        }

        if (!stopped) {
          await new Promise(resolve => setTimeout(resolve, pollInterval));
        }
      }
    };

    poll();

    return () => {
      stopped = true;
    };
  },

  /**
   * Parse a Server-Sent Events (SSE) chunk line
   * @param line - SSE line in format "data: {json}" or "data: [DONE]"
   * @returns Parsed JSON object or null for [DONE] marker, empty lines, or invalid data
   */
  parseSSEChunk(line: string): Record<string, unknown> | null {
    const trimmedLine = line.trim();

    if (!trimmedLine) {
      return null;
    }

    if (!trimmedLine.startsWith('data:')) {
      return null;
    }

    const data = trimmedLine.substring(5).trim();
    if (data === '[DONE]') {
      return null;
    }

    try {
      return JSON.parse(data) as Record<string, unknown>;
    } catch {
      return null;
    }
  },

  async startStreamChatResponse(
    namespace: string,
    input: string,
    targetType: string,
    targetName: string,
    options: ChatStreamOptions = {},
  ): Promise<{
    queryName: string;
    chunks: AsyncGenerator<Record<string, unknown>, void, unknown>;
  }> {
    const { abortSignal, ...queryOptions } = options;
    const query = await this.submitChatQuery(
      namespace,
      input,
      targetType,
      targetName,
      queryOptions,
    );

    const queryName = query.name;
    const self = this;

    async function* generateChunks(): AsyncGenerator<
      Record<string, unknown>,
      void,
      unknown
    > {
      const response = await fetch(
        apiUrl(
          `/api/v1/broker/chunks?watch=true&query-id=${queryName}&namespace=${encodeURIComponent(namespace)}`,
        ),
        {
          signal: abortSignal,
        },
      );

      if (!response.ok) {
        let code: string | undefined;
        let fallback: string | undefined;
        try {
          const body = await response.json();
          if (body && typeof body === 'object') {
            if (typeof body.code === 'string') code = body.code;
            if (typeof body.fallback === 'string') fallback = body.fallback;
          }
        } catch {}
        const message = `Failed to connect to stream: ${response.statusText}`;
        if (
          response.status === 503 &&
          (code === undefined || code === 'broker_unavailable')
        ) {
          throw new BrokerUnavailableError(
            message,
            response.status,
            code,
            fallback,
            queryName,
          );
        }
        throw new Error(message);
      }

      const reader = response.body?.getReader();
      if (!reader) {
        throw new Error('No response body available for streaming');
      }

      const decoder = new TextDecoder();
      let buffer = '';

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            break;
          }

          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n\n');
          buffer = lines.pop() || '';

          for (const line of lines) {
            const chunk = self.parseSSEChunk(line);
            if (chunk) {
              yield chunk;
            }
          }
        }
      } finally {
        // cancel() releases the lock and aborts the transfer, so an early break
        // stops the SSE download instead of leaking a streaming connection.
        await reader.cancel().catch(() => {});
      }
    }

    return { queryName, chunks: generateChunks() };
  },

  async *streamChatResponse(
    namespace: string,
    input: string,
    targetType: string,
    targetName: string,
    options: ChatStreamOptions = {},
  ): AsyncGenerator<Record<string, unknown>, void, unknown> {
    const { chunks } = await this.startStreamChatResponse(
      namespace,
      input,
      targetType,
      targetName,
      options,
    );
    yield* chunks;
  },

  async cancelQuery(
    namespace: string,
    queryName: string,
  ): Promise<QueryDetailResponse> {
    return await apiClient.patch(
      `/api/v1/queries/${queryName}/cancel`,
      undefined,
      { params: { namespace } },
    );
  },
};
