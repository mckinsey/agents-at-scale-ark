import { beforeEach, describe, expect, it, vi } from 'vitest';

import { apiClient } from '@/lib/api/client';
import { fetchAllPages, fetchPage } from '@/lib/api/pagination';

vi.mock('@/lib/api/client', () => ({
  apiClient: {
    get: vi.fn(),
  },
}));

describe('fetchAllPages', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns items from a single page when there is no continue token', async () => {
    vi.mocked(apiClient.get).mockResolvedValueOnce({
      items: [{ name: 'a' }, { name: 'b' }],
      continue_token: null,
    });

    const result = await fetchAllPages<{ name: string }>('/api/v1/agents');

    expect(result).toEqual([{ name: 'a' }, { name: 'b' }]);
    expect(apiClient.get).toHaveBeenCalledTimes(1);
    expect(apiClient.get).toHaveBeenCalledWith('/api/v1/agents', {
      params: { limit: 100 },
    });
  });

  it('follows continue tokens across pages and concatenates items', async () => {
    vi.mocked(apiClient.get)
      .mockResolvedValueOnce({ items: [{ name: 'a' }], continue_token: 't1' })
      .mockResolvedValueOnce({ items: [{ name: 'b' }], continue_token: 't2' })
      .mockResolvedValueOnce({ items: [{ name: 'c' }], continue_token: null });

    const result = await fetchAllPages<{ name: string }>('/api/v1/agents');

    expect(result).toEqual([{ name: 'a' }, { name: 'b' }, { name: 'c' }]);
    expect(apiClient.get).toHaveBeenCalledTimes(3);
    expect(apiClient.get).toHaveBeenNthCalledWith(2, '/api/v1/agents', {
      params: { limit: 100, continue: 't1' },
    });
    expect(apiClient.get).toHaveBeenNthCalledWith(3, '/api/v1/agents', {
      params: { limit: 100, continue: 't2' },
    });
  });

  it('stops when continue token is absent from the response', async () => {
    vi.mocked(apiClient.get).mockResolvedValueOnce({ items: [{ name: 'a' }] });

    const result = await fetchAllPages<{ name: string }>('/api/v1/agents');

    expect(result).toEqual([{ name: 'a' }]);
    expect(apiClient.get).toHaveBeenCalledTimes(1);
  });

  it('merges caller-provided params with pagination params', async () => {
    vi.mocked(apiClient.get).mockResolvedValueOnce({
      items: [],
      continue_token: null,
    });

    await fetchAllPages('/api/v1/agents', { namespace: 'demo' });

    expect(apiClient.get).toHaveBeenCalledWith('/api/v1/agents', {
      params: { namespace: 'demo', limit: 100 },
    });
  });
});

describe('fetchPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('fetches exactly one page and exposes the cursor and remaining count', async () => {
    vi.mocked(apiClient.get).mockResolvedValueOnce({
      items: [{ name: 'a' }],
      continue_token: 't1',
      remaining_item_count: 42,
    });

    const page = await fetchPage<{ name: string }>('/api/v1/agents', {
      namespace: 'demo',
    });

    expect(page).toEqual({
      items: [{ name: 'a' }],
      continueToken: 't1',
      remainingItemCount: 42,
    });
    expect(apiClient.get).toHaveBeenCalledTimes(1);
    expect(apiClient.get).toHaveBeenCalledWith('/api/v1/agents', {
      params: { namespace: 'demo', limit: 100 },
    });
  });

  it('sends the continue token for a follow-up page', async () => {
    vi.mocked(apiClient.get).mockResolvedValueOnce({ items: [] });

    const page = await fetchPage('/api/v1/agents', { namespace: 'demo' }, 't1');

    expect(apiClient.get).toHaveBeenCalledWith('/api/v1/agents', {
      params: { namespace: 'demo', limit: 100, continue: 't1' },
    });
    expect(page.continueToken).toBeNull();
    expect(page.remainingItemCount).toBeNull();
  });

  it('treats an empty continue token as the last page', async () => {
    vi.mocked(apiClient.get).mockResolvedValueOnce({
      items: [],
      continue_token: '',
    });

    const page = await fetchPage('/api/v1/agents');

    expect(page.continueToken).toBeNull();
  });
});
