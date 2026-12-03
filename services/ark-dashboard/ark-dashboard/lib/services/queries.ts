import { trackEvent } from '@/lib/analytics/singleton';
import { apiClient } from '@/lib/api/client';
import type { components } from '@/lib/api/generated/types';

type QueryListResponse = components['schemas']['QueryListResponse'];
type QueryDetailResponse = components['schemas']['QueryDetailResponse'];
type QueryCreateRequest = components['schemas']['QueryCreateRequest'];
type QueryUpdateRequest = components['schemas']['QueryUpdateRequest'];
type QueryMessagesResponse = components['schemas']['QueryMessagesResponse'];

export interface QueryMessageToolCall {
  id: string;
  type: string;
  function: { name: string; arguments: string };
}

export interface QueryMessage {
  role: string;
  content?: string;
  name?: string;
  tool_calls?: QueryMessageToolCall[];
  tool_call_id?: string;
}

export interface ListQueriesParams {
  page?: number;
  pageSize?: number;
  search?: string;
}

function isQueryMessage(value: unknown): value is QueryMessage {
  return (
    typeof value === 'object' &&
    value !== null &&
    'role' in value &&
    typeof value.role === 'string'
  );
}

export const queriesService = {
  async list(
    namespace: string,
    params: ListQueriesParams = {},
  ): Promise<QueryListResponse> {
    const search = new URLSearchParams();
    if (params.page !== undefined) search.set('page', String(params.page));
    if (params.pageSize !== undefined) search.set('page_size', String(params.pageSize));
    if (params.search) search.set('search', params.search);
    const qs = search.toString();
    const response = await apiClient.get<QueryListResponse>(
      `/api/v1/queries${qs ? `?${qs}` : ''}`,
      { params: { namespace } },
    );
    return response;
  },

  async get(
    namespace: string,
    queryName: string,
  ): Promise<QueryDetailResponse> {
    const response = await apiClient.get<QueryDetailResponse>(
      `/api/v1/queries/${queryName}`,
      { params: { namespace } },
    );
    return response;
  },

  async getMessages(
    namespace: string,
    queryName: string,
  ): Promise<QueryMessage[]> {
    try {
      const response = await apiClient.get<QueryMessagesResponse>(
        `/api/v1/queries/${queryName}/messages`,
        { params: { namespace } },
      );
      const items: unknown[] = response.items;
      return items.filter(isQueryMessage);
    } catch {
      return [];
    }
  },

  async create(
    namespace: string,
    query: QueryCreateRequest,
  ): Promise<QueryDetailResponse> {
    const response = await apiClient.post<QueryDetailResponse>(
      `/api/v1/queries`,
      query,
      { params: { namespace } },
    );

    trackEvent({
      name: 'query_created',
      properties: {
        queryName: response.name,
        targetType: query.target?.type,
        targetName: query.target?.name,
        hasMemory: !!query.memory,
        hasTimeout: !!query.timeout,
      },
    });

    return response;
  },

  async update(
    namespace: string,
    queryName: string,
    query: QueryUpdateRequest,
  ): Promise<QueryDetailResponse> {
    const response = await apiClient.put<QueryDetailResponse>(
      `/api/v1/queries/${queryName}`,
      query,
      { params: { namespace } },
    );
    return response;
  },

  async delete(namespace: string, queryName: string): Promise<void> {
    await apiClient.delete(`/api/v1/queries/${queryName}`, {
      params: { namespace },
    });

    trackEvent({
      name: 'query_deleted',
      properties: {
        queryName,
      },
    });
  },

  async cancel(
    namespace: string,
    queryName: string,
  ): Promise<QueryDetailResponse> {
    const response = await apiClient.patch<QueryDetailResponse>(
      `/api/v1/queries/${queryName}/cancel`,
      undefined,
      { params: { namespace } },
    );

    trackEvent({
      name: 'query_canceled',
      properties: {
        queryName,
      },
    });

    return response;
  },

  async getStatus(namespace: string, queryName: string): Promise<string> {
    try {
      const query = await this.get(namespace, queryName);
      return (query.status as { phase?: string })?.phase || 'unknown';
    } catch (error) {
      console.error(`Failed to get status for query ${queryName}:`, error);
      return 'unknown';
    }
  },

  async streamQueryStatus(
    namespace: string,
    queryName: string,
    onUpdate: (status: string, query?: QueryDetailResponse) => void,
  ): Promise<{ terminal: boolean; finalStatus: string }> {
    return new Promise(resolve => {
      const pollStatus = async () => {
        try {
          const query = await this.get(namespace, queryName);
          const status =
            (query.status as { phase?: string })?.phase || 'unknown';

          onUpdate(status, query);

          if (
            status === 'done' ||
            status === 'error' ||
            status === 'canceled'
          ) {
            resolve({ terminal: true, finalStatus: status });
          } else {
            setTimeout(pollStatus, 1000);
          }
        } catch (error) {
          console.error(
            `Error streaming status for query ${queryName}:`,
            error,
          );
          onUpdate('error');
          resolve({ terminal: true, finalStatus: 'error' });
        }
      };

      pollStatus();
    });
  },
};
