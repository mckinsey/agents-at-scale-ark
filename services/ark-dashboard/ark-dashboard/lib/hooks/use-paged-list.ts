import { useInfiniteQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import type { ListPage } from '@/lib/api/pagination';
import { useNamespace } from '@/providers/NamespaceProvider';

export const PAGED_QUERY_KEY_SEGMENT = 'paged';

export type PageFetcher<T> = (
  namespace: string,
  continueToken: string | null,
) => Promise<ListPage<T>>;

export interface PagedListOptions {
  refetchInterval?: number;
}

export interface PagedListPagination {
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  totalCount: number | null;
  onLoadMore: () => void;
}

export interface PagedListResult<T> {
  items: T[];
  isPending: boolean;
  error: unknown;
  dataUpdatedAt: number;
  refetch: () => void;
  pagination: PagedListPagination;
}

export function usePagedList<T>(
  baseQueryKey: string,
  fetcher: PageFetcher<T>,
  options: PagedListOptions = {},
): PagedListResult<T> {
  const { namespace } = useNamespace();

  const query = useInfiniteQuery({
    queryKey: [baseQueryKey, PAGED_QUERY_KEY_SEGMENT, namespace],
    queryFn: ({ pageParam }) => fetcher(namespace, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: lastPage => lastPage.continueToken ?? undefined,
    enabled: Boolean(namespace),
    refetchInterval: options.refetchInterval,
  });

  const pages = query.data?.pages;

  const items = useMemo(
    () => pages?.flatMap(page => page.items) ?? [],
    [pages],
  );

  const lastPage = pages?.at(-1);
  const totalCount =
    lastPage && lastPage.remainingItemCount !== null
      ? items.length + lastPage.remainingItemCount
      : null;

  const { fetchNextPage, hasNextPage, isFetchingNextPage, refetch } = query;

  return {
    items,
    isPending: query.isPending,
    error: query.error,
    dataUpdatedAt: query.dataUpdatedAt,
    refetch: () => {
      refetch();
    },
    pagination: {
      hasNextPage,
      isFetchingNextPage,
      totalCount: hasNextPage ? totalCount : items.length,
      onLoadMore: () => {
        if (hasNextPage && !isFetchingNextPage) {
          fetchNextPage();
        }
      },
    },
  };
}
