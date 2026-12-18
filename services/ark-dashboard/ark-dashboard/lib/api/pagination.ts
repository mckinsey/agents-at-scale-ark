import type { APIClient } from '@/lib/api/client';
import { apiClient } from '@/lib/api/client';

const PAGE_LIMIT = 100;

interface PaginatedResponse<T> {
  items: T[];
  continue_token?: string | null;
  remaining_item_count?: number | null;
}

export interface ListPage<T> {
  items: T[];
  continueToken: string | null;
  remainingItemCount: number | null;
}

type PageParams = Record<string, string | number | boolean>;

export async function fetchPage<T>(
  endpoint: string,
  params: PageParams = {},
  continueToken?: string | null,
  client: APIClient = apiClient,
): Promise<ListPage<T>> {
  const pageParams: PageParams = { ...params, limit: PAGE_LIMIT };
  if (continueToken) {
    pageParams.continue = continueToken;
  }

  const response = await client.get<PaginatedResponse<T>>(endpoint, {
    params: pageParams,
  });

  return {
    items: response.items,
    continueToken: response.continue_token || null,
    remainingItemCount: response.remaining_item_count ?? null,
  };
}

/**
 * Fetch every page of a cursor-paginated list endpoint and return the
 * concatenated items. Follows the `continue_token` returned by ark-api until
 * the server reports the last page (`continue_token` null/absent).
 *
 * Pass `client` to run against the server-side API client (SSR/API routes);
 * defaults to the browser client.
 */
export async function fetchAllPages<T>(
  endpoint: string,
  params: PageParams = {},
  client: APIClient = apiClient,
): Promise<T[]> {
  const items: T[] = [];
  let continueToken: string | null = null;

  do {
    const page: ListPage<T> = await fetchPage<T>(
      endpoint,
      params,
      continueToken,
      client,
    );
    items.push(...page.items);
    continueToken = page.continueToken;
  } while (continueToken);

  return items;
}
