import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { APIError } from '@/lib/api/errors';
import type { components } from '@/lib/api/generated/types';
import { queriesService } from '@/lib/services/queries';
import {
  useGetQuery,
  useGetQueryTrace,
  useListQueries,
} from '@/lib/services/queries-hooks';

vi.mock('@/providers/NamespaceProvider', () => ({
  useNamespace: () => ({
    namespace: 'default',
    isNamespaceResolved: true,
    isPending: false,
    readOnlyMode: false,
  }),
}));

vi.mock('@/lib/services/queries', () => ({
  queriesService: {
    list: vi.fn(),
    get: vi.fn(),
    getTrace: vi.fn(),
  },
}));

const createWrapper = () => {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
};

describe('useListQueries', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('calls queriesService.list with no params when none given', async () => {
    vi.mocked(queriesService.list).mockResolvedValue({
      items: [],
      count: 0,
      total: 0,
      page: 1,
      page_size: 25,
    } as any);

    const { result } = renderHook(() => useListQueries(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(queriesService.list).toHaveBeenCalledWith('default', {});
  });

  it('passes pagination and search params through to the service', async () => {
    vi.mocked(queriesService.list).mockResolvedValue({
      items: [],
      count: 0,
      total: 0,
      page: 2,
      page_size: 15,
    } as any);

    const { result } = renderHook(
      () => useListQueries({ page: 2, pageSize: 15, search: 'hello' }),
      { wrapper: createWrapper() },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(queriesService.list).toHaveBeenCalledWith('default', {
      page: 2,
      pageSize: 15,
      search: 'hello',
    });
  });

  it('returns the data from the service', async () => {
    const mockResponse = {
      items: [{ name: 'q-1', namespace: 'default', input: 'hi' }],
      count: 1,
      total: 42,
      page: 1,
      page_size: 25,
    };
    vi.mocked(queriesService.list).mockResolvedValue(mockResponse as any);

    const { result } = renderHook(() => useListQueries(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(result.current.data).toEqual(mockResponse);
  });

  it('surfaces errors from the service', async () => {
    const error = new Error('Network error');
    vi.mocked(queriesService.list).mockRejectedValue(error);

    const { result } = renderHook(() => useListQueries(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(result.current.error).toEqual(error);
  });

  it('creates distinct cache entries per params combination', async () => {
    vi.mocked(queriesService.list).mockResolvedValue({
      items: [],
      count: 0,
      total: 0,
      page: 1,
      page_size: 25,
    } as any);

    const wrapper = createWrapper();

    const { result: r1 } = renderHook(() => useListQueries({ page: 1 }), {
      wrapper,
    });
    const { result: r2 } = renderHook(() => useListQueries({ page: 2 }), {
      wrapper,
    });

    await waitFor(() => expect(r1.current.isSuccess).toBe(true));
    await waitFor(() => expect(r2.current.isSuccess).toBe(true));

    expect(queriesService.list).toHaveBeenCalledTimes(2);
    expect(queriesService.list).toHaveBeenNthCalledWith(1, 'default', {
      page: 1,
    });
    expect(queriesService.list).toHaveBeenNthCalledWith(2, 'default', {
      page: 2,
    });
  });
});

const listPage = (
  phases: (string | undefined)[],
): components['schemas']['QueryListResponse'] => ({
  items: phases.map((phase, index) => ({
    name: `q-${index}`,
    namespace: 'default',
    input: 'hi',
    type: 'user',
    status: phase === undefined ? undefined : { phase },
  })),
  count: phases.length,
  total: phases.length,
  page: 1,
  page_size: 25,
});

describe('useListQueries polling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('polls while a query is running and stops once every query is terminal', async () => {
    vi.mocked(queriesService.list)
      .mockResolvedValueOnce(listPage(['running', 'done']))
      .mockResolvedValue(listPage(['done', 'done']));

    const { result } = renderHook(() => useListQueries(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(queriesService.list).toHaveBeenCalledTimes(1);

    await act(() => vi.advanceTimersByTimeAsync(5000));
    await waitFor(() => expect(queriesService.list).toHaveBeenCalledTimes(2));

    await act(() => vi.advanceTimersByTimeAsync(15000));
    expect(queriesService.list).toHaveBeenCalledTimes(2);
  });

  it('polls while a query has no phase yet', async () => {
    vi.mocked(queriesService.list).mockResolvedValue(listPage([undefined]));

    const { result } = renderHook(() => useListQueries(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    await act(() => vi.advanceTimersByTimeAsync(5000));
    await waitFor(() => expect(queriesService.list).toHaveBeenCalledTimes(2));
  });

  it('does not poll when every query is terminal', async () => {
    vi.mocked(queriesService.list).mockResolvedValue(
      listPage(['done', 'error', 'canceled']),
    );

    const { result } = renderHook(() => useListQueries(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    await act(() => vi.advanceTimersByTimeAsync(15000));
    expect(queriesService.list).toHaveBeenCalledTimes(1);
  });
});

describe('useGetQuery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('fetches a query by name and returns the data', async () => {
    const mockQuery = {
      name: 'q-1',
      namespace: 'default',
      status: { phase: 'done' },
    };
    vi.mocked(queriesService.get).mockResolvedValue(mockQuery as any);

    const { result } = renderHook(() => useGetQuery('q-1'), {
      wrapper: createWrapper(),
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(queriesService.get).toHaveBeenCalledWith('default', 'q-1');
    expect(result.current.data).toEqual(mockQuery);
  });

  it('does not fetch when query name is null', () => {
    const { result } = renderHook(() => useGetQuery(null), {
      wrapper: createWrapper(),
    });

    expect(result.current.fetchStatus).toBe('idle');
    expect(queriesService.get).not.toHaveBeenCalled();
  });

  it('does not fetch when disabled', () => {
    const { result } = renderHook(() => useGetQuery('q-1', false), {
      wrapper: createWrapper(),
    });

    expect(result.current.fetchStatus).toBe('idle');
    expect(queriesService.get).not.toHaveBeenCalled();
  });

  it('surfaces errors from the service', async () => {
    vi.mocked(queriesService.get).mockRejectedValue(new Error('boom'));

    const { result } = renderHook(() => useGetQuery('q-1'), {
      wrapper: createWrapper(),
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
  });
});

describe('useGetQueryTrace', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('fetches the trace of a query in the current namespace', async () => {
    const trace = {
      name: 'q-1',
      source: 'broker',
      complete: true,
      messages: [],
    };
    vi.mocked(queriesService.getTrace).mockResolvedValue(trace as any);

    const { result } = renderHook(() => useGetQueryTrace('q-1'), {
      wrapper: createWrapper(),
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(queriesService.getTrace).toHaveBeenCalledWith('default', 'q-1');
    expect(result.current.data).toEqual(trace);
  });

  it('does not retry when the API has no trace endpoint', async () => {
    vi.mocked(queriesService.getTrace).mockRejectedValue(
      new APIError('Not found', 404),
    );

    const { result } = renderHook(() => useGetQueryTrace('q-1'), {
      wrapper: createWrapper(),
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(queriesService.getTrace).toHaveBeenCalledTimes(1);
  });

  it('rejects a manual refetch without a query name', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retryDelay: 0 } },
    });
    const { result } = renderHook(() => useGetQueryTrace(null), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={queryClient}>
          {children}
        </QueryClientProvider>
      ),
    });

    const refetched = await result.current.refetch();

    expect(refetched.error).toEqual(new Error('Query name is required'));
    expect(queriesService.getTrace).not.toHaveBeenCalled();
  });

  it('does not fetch while disabled', () => {
    renderHook(() => useGetQueryTrace('q-1', false), {
      wrapper: createWrapper(),
    });

    expect(queriesService.getTrace).not.toHaveBeenCalled();
  });
});
