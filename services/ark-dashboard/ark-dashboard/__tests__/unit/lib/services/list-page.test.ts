import { beforeEach, describe, expect, it, vi } from 'vitest';

import { apiClient } from '@/lib/api/client';
import { agentsService } from '@/lib/services/agents';
import { mcpServersService } from '@/lib/services/mcp-servers';
import { modelsService } from '@/lib/services/models';
import { teamsService } from '@/lib/services/teams';

vi.mock('@/lib/api/client', async importOriginal => ({
  ...(await importOriginal<object>()),
  apiClient: { get: vi.fn() },
}));

const cases = [
  {
    name: 'agents',
    listPage: agentsService.listPage,
    endpoint: '/api/v1/agents',
    extraParams: { view: 'summary' },
  },
  {
    name: 'models',
    listPage: modelsService.listPage,
    endpoint: '/api/v1/models',
    extraParams: { view: 'summary' },
  },
  {
    name: 'teams',
    listPage: teamsService.listPage,
    endpoint: '/api/v1/teams',
    extraParams: {},
  },
  {
    name: 'mcp-servers',
    listPage: mcpServersService.listPage,
    endpoint: '/api/v1/mcp-servers',
    extraParams: {},
  },
];

describe.each(cases)(
  '$name listPage',
  ({ listPage, endpoint, extraParams }) => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it('fetches one page in the given namespace and maps ids', async () => {
      vi.mocked(apiClient.get).mockResolvedValueOnce({
        items: [{ name: 'first' }],
        continue_token: 'next',
        remaining_item_count: 5,
      });

      const page = await listPage('test-namespace', null);

      expect(apiClient.get).toHaveBeenCalledTimes(1);
      expect(apiClient.get).toHaveBeenCalledWith(endpoint, {
        params: { namespace: 'test-namespace', ...extraParams, limit: 100 },
      });
      expect(page.items).toEqual([
        expect.objectContaining({ name: 'first', id: 'first' }),
      ]);
      expect(page.continueToken).toBe('next');
      expect(page.remainingItemCount).toBe(5);
    });

    it('keeps the namespace on follow-up pages', async () => {
      vi.mocked(apiClient.get).mockResolvedValueOnce({
        items: [],
        continue_token: null,
      });

      await listPage('test-namespace', 'next');

      expect(apiClient.get).toHaveBeenCalledWith(endpoint, {
        params: {
          namespace: 'test-namespace',
          ...extraParams,
          limit: 100,
          continue: 'next',
        },
      });
    });
  },
);
