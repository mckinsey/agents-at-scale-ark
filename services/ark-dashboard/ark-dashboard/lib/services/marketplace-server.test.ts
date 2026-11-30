import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getArkApiAuthHeaders } from '@/lib/auth/server-auth-headers';
import { getMarketplaceItemById } from '@/lib/services/marketplace-server';

const { mockGet } = vi.hoisted(() => ({ mockGet: vi.fn() }));

vi.mock('@/lib/api/server-client', () => ({
  serverApiClient: { get: mockGet },
}));

vi.mock('@/lib/auth/server-auth-headers', () => ({
  getArkApiAuthHeaders: vi.fn(),
}));

function createRequest() {
  return new NextRequest(
    new URL('http://localhost/api/marketplace/phoenix?namespace=team-a'),
  );
}

const group = {
  source: 'github',
  items: [{ name: 'Phoenix', description: 'Observability platform' }],
};

function mockGroups(groups: Record<string, unknown>[]) {
  vi.mocked(getArkApiAuthHeaders).mockResolvedValueOnce({});
  mockGet.mockResolvedValueOnce(groups);
}

describe('marketplace-server', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGet.mockResolvedValue([group]);
  });

  it('forwards the minted Authorization header to serverApiClient', async () => {
    vi.mocked(getArkApiAuthHeaders).mockResolvedValueOnce({
      Authorization: 'Bearer test-token',
    });

    const request = createRequest();
    await getMarketplaceItemById(request, 'phoenix', 'team-a');

    expect(getArkApiAuthHeaders).toHaveBeenCalledWith(request);
    expect(mockGet).toHaveBeenCalledWith(
      '/v1/namespaces/team-a/marketplace-items',
      { headers: { Authorization: 'Bearer test-token' } },
    );
  });

  it('calls serverApiClient without a header when no session token is minted', async () => {
    vi.mocked(getArkApiAuthHeaders).mockResolvedValueOnce({});

    await getMarketplaceItemById(createRequest(), 'phoenix', 'team-a');

    expect(mockGet).toHaveBeenCalledWith(
      '/v1/namespaces/team-a/marketplace-items',
      { headers: {} },
    );
  });

  it('returns the item of the first source that lists it', async () => {
    mockGroups([
      { ...group, source: 'agents-at-scale-marketplace', displayName: 'Ark' },
      { ...group, source: 'internal-mirror', displayName: 'Internal Mirror' },
    ]);

    const item = await getMarketplaceItemById(
      createRequest(),
      'phoenix',
      'team-a',
    );

    expect(item?.source).toBe('Ark');
  });

  it('labels the item with the source display name', async () => {
    mockGroups([
      { ...group, source: 'internal-mirror', displayName: 'Internal Mirror' },
    ]);

    const item = await getMarketplaceItemById(
      createRequest(),
      'phoenix',
      'team-a',
    );

    expect(item?.source).toBe('Internal Mirror');
  });
});
