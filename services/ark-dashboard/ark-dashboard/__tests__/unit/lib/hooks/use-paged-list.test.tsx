import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ListPage } from '@/lib/api/pagination';
import {
  PAGED_QUERY_KEY_SEGMENT,
  usePagedList,
} from '@/lib/hooks/use-paged-list';

const mockNamespace = { value: 'test-namespace' };

vi.mock('@/providers/NamespaceProvider', () => ({
  useNamespace: () => ({
    namespace: mockNamespace.value,
    isNamespaceResolved: true,
    isPending: false,
    readOnlyMode: false,
  }),
}));

interface Item {
  name: string;
}

const KEY = 'test-list';

const page = (
  names: string[],
  continueToken: string | null,
  remainingItemCount: number | null = null,
): ListPage<Item> => ({
  items: names.map(name => ({ name })),
  continueToken,
  remainingItemCount,
});

const createQueryClient = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false } } });

const withClient = (client: QueryClient) => {
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return Wrapper;
};

describe('usePagedList', () => {
  beforeEach(() => {
    mockNamespace.value = 'test-namespace';
  });

  it('renders from a single page request', async () => {
    const fetcher = vi.fn().mockResolvedValue(page(['a', 'b'], 't1', 98));

    const { result } = renderHook(() => usePagedList<Item>(KEY, fetcher), {
      wrapper: withClient(createQueryClient()),
    });

    await waitFor(() => expect(result.current.isPending).toBe(false));

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalledWith('test-namespace', null);
    expect(result.current.items).toEqual([{ name: 'a' }, { name: 'b' }]);
    expect(result.current.pagination.hasNextPage).toBe(true);
    expect(result.current.pagination.totalCount).toBe(100);
  });

  it('loads the next page with exactly one request using the continue token', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(page(['a'], 't1', 1))
      .mockResolvedValueOnce(page(['b'], null));

    const { result } = renderHook(() => usePagedList<Item>(KEY, fetcher), {
      wrapper: withClient(createQueryClient()),
    });

    await waitFor(() => expect(result.current.isPending).toBe(false));

    act(() => {
      result.current.pagination.onLoadMore();
    });

    await waitFor(() => expect(result.current.items).toHaveLength(2));

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenNthCalledWith(2, 'test-namespace', 't1');
    expect(result.current.pagination.hasNextPage).toBe(false);
    expect(result.current.pagination.totalCount).toBe(2);
  });

  it('reports no total while more pages exist and the server gives no count', async () => {
    const fetcher = vi.fn().mockResolvedValue(page(['a'], 't1'));

    const { result } = renderHook(() => usePagedList<Item>(KEY, fetcher), {
      wrapper: withClient(createQueryClient()),
    });

    await waitFor(() => expect(result.current.isPending).toBe(false));

    expect(result.current.pagination.totalCount).toBeNull();
  });

  it('handles an empty collection', async () => {
    const fetcher = vi.fn().mockResolvedValue(page([], null));

    const { result } = renderHook(() => usePagedList<Item>(KEY, fetcher), {
      wrapper: withClient(createQueryClient()),
    });

    await waitFor(() => expect(result.current.isPending).toBe(false));

    expect(result.current.items).toEqual([]);
    expect(result.current.pagination.hasNextPage).toBe(false);
    expect(result.current.pagination.totalCount).toBe(0);
  });

  it('ignores load more when there is no next page', async () => {
    const fetcher = vi.fn().mockResolvedValue(page(['a'], null));

    const { result } = renderHook(() => usePagedList<Item>(KEY, fetcher), {
      wrapper: withClient(createQueryClient()),
    });

    await waitFor(() => expect(result.current.isPending).toBe(false));

    act(() => {
      result.current.pagination.onLoadMore();
    });

    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('does not fetch until the namespace is known', () => {
    mockNamespace.value = '';
    const fetcher = vi.fn();

    renderHook(() => usePagedList<Item>(KEY, fetcher), {
      wrapper: withClient(createQueryClient()),
    });

    expect(fetcher).not.toHaveBeenCalled();
  });

  it('keys the entry by namespace so prefix invalidation reaches it', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(page(['a'], null))
      .mockResolvedValueOnce(page(['a', 'b'], null));
    const client = createQueryClient();

    const { result } = renderHook(() => usePagedList<Item>(KEY, fetcher), {
      wrapper: withClient(client),
    });

    await waitFor(() => expect(result.current.isPending).toBe(false));

    expect(
      client.getQueryData([KEY, PAGED_QUERY_KEY_SEGMENT, 'test-namespace']),
    ).toBeDefined();

    await act(async () => {
      await client.invalidateQueries({ queryKey: [KEY] });
    });

    await waitFor(() => expect(result.current.items).toHaveLength(2));
  });

  it('starts from the first page again when the namespace changes', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(page(['a'], 't1'))
      .mockResolvedValueOnce(page(['other'], null));

    const { result, rerender } = renderHook(
      () => usePagedList<Item>(KEY, fetcher),
      { wrapper: withClient(createQueryClient()) },
    );

    await waitFor(() => expect(result.current.isPending).toBe(false));

    mockNamespace.value = 'other-namespace';
    rerender();

    await waitFor(() =>
      expect(result.current.items).toEqual([{ name: 'other' }]),
    );
    expect(fetcher).toHaveBeenLastCalledWith('other-namespace', null);
  });
});
