import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Provider, createStore } from 'jotai';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { storedIsMarketplaceInstallEnabledAtom } from '@/atoms/experimental-features';
import { MarketplaceInstallDialog } from '@/components/marketplace/marketplace-install-dialog';
import { APIError } from '@/lib/api/errors';
import type { MarketplaceItem } from '@/lib/api/generated/marketplace-types';
import type * as MarketplaceInstalls from '@/lib/services/marketplace-installs';
import {
  type MarketplaceInstallPreview,
  type MarketplaceInstallRecord,
  type MarketplaceInstallResource,
  marketplaceInstallsService,
} from '@/lib/services/marketplace-installs';

vi.mock('@/providers/NamespaceProvider', () => ({
  useNamespace: () => ({
    namespace: 'tenant-a',
    isNamespaceResolved: true,
    isPending: false,
    readOnlyMode: false,
  }),
}));

vi.mock('@/lib/services/marketplace-installs', async importOriginal => {
  const actual = await importOriginal<typeof MarketplaceInstalls>();
  return {
    ...actual,
    marketplaceInstallsService: {
      getCapability: vi.fn(),
      list: vi.fn(),
      get: vi.fn(),
      preview: vi.fn(),
      start: vi.fn(),
    },
  };
});

const service = vi.mocked(marketplaceInstallsService);
const DIGEST = `sha256:${'0123456789abcdef'.repeat(4)}`;

const item: MarketplaceItem = {
  id: 'fixture-ok',
  name: 'Fixture OK',
  description: '',
  shortDescription: '',
  category: 'tools',
  type: 'service',
  version: '0.1.0',
  author: 'Ark',
  status: 'available',
  featured: false,
  downloads: 0,
  tags: [],
  createdAt: '',
  updatedAt: '',
  catalog: {
    source: 'fixtures',
    name: 'fixture-ok',
    helmReleaseName: 'fixture-ok',
    installable: true,
  },
};

function resource(
  overrides: Partial<MarketplaceInstallResource> = {},
): MarketplaceInstallResource {
  return {
    apiVersion: 'v1',
    kind: 'ConfigMap',
    name: 'fixture-ok-config',
    hook: false,
    state: 'free',
    ...overrides,
  };
}

function preview(
  overrides: Partial<MarketplaceInstallPreview> = {},
): MarketplaceInstallPreview {
  return {
    blocked: false,
    chartName: 'fixture-ok',
    chartRef: 'oci://registry.local:5000/charts/fixture-ok',
    chartVersion: '0.1.0',
    digest: DIGEST,
    expiresAt: '2026-11-30T12:00:00Z',
    itemName: 'fixture-ok',
    namespace: 'tenant-a',
    releaseName: 'fixture-ok',
    resources: [resource()],
    source: 'fixtures',
    ...overrides,
  };
}

function renderDialog(records: MarketplaceInstallRecord[] = [], open = true) {
  service.getCapability.mockResolvedValue({ enabled: true });
  service.list.mockResolvedValue(records);
  const store = createStore();
  store.set(storedIsMarketplaceInstallEnabledAtom, true);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <Provider store={store}>
      <QueryClientProvider client={queryClient}>
        <MarketplaceInstallDialog
          item={item}
          open={open}
          onOpenChange={vi.fn()}
        />
      </QueryClientProvider>
    </Provider>,
  );
}

describe('MarketplaceInstallDialog preview', () => {
  beforeEach(() => vi.clearAllMocks());

  it('asks for nothing while closed', () => {
    renderDialog([], false);
    expect(service.preview).not.toHaveBeenCalled();
  });

  it('previews the item by catalogue name and source', async () => {
    service.preview.mockResolvedValue(preview());
    renderDialog();

    expect(await screen.findByText('fixture-ok-config')).toBeInTheDocument();
    expect(service.preview).toHaveBeenCalledWith(
      'tenant-a',
      'fixture-ok',
      'fixtures',
    );
    expect(screen.getByText('fixtures')).toBeInTheDocument();
    expect(screen.getByText('0.1.0')).toBeInTheDocument();
    expect(screen.getByTitle(DIGEST)).toHaveTextContent('sha256:0123456789ab…');
    expect(
      screen.getByTitle('oci://registry.local:5000/charts/fixture-ok'),
    ).toBeInTheDocument();
    expect(screen.getByText('New')).toBeInTheDocument();
  });

  it('follows the blocked flag of the server, not the rows', async () => {
    service.preview.mockResolvedValue(preview({ blocked: true }));
    renderDialog();
    expect(
      await screen.findByText('This install cannot proceed as it is.'),
    ).toBeInTheDocument();
  });

  it('does not block on rows the server accepts', async () => {
    service.preview.mockResolvedValue(
      preview({
        blocked: false,
        resources: [resource({ state: 'conflict-release' })],
      }),
    );
    renderDialog();
    expect(
      await screen.findByText('Owned by another release'),
    ).toBeInTheDocument();
    expect(
      screen.queryByText('This install cannot proceed as it is.'),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/cannot be installed as/)).toBeNull();
  });

  it('does not claim zero blocked resources', async () => {
    service.preview.mockResolvedValue(preview({ blocked: true }));
    renderDialog();
    expect(
      await screen.findByText(
        'This install cannot proceed. Contact the platform team.',
      ),
    ).toBeInTheDocument();
  });

  it('counts the blocked resources', async () => {
    service.preview.mockResolvedValue(
      preview({
        blocked: true,
        resources: [
          resource({ name: 'a', state: 'rbac-escalation' }),
          resource({ name: 'b', state: 'psa-violation' }),
          resource({ name: 'c' }),
        ],
      }),
    );
    renderDialog();
    expect(
      await screen.findByText(/^2 resources cannot be installed/),
    ).toBeInTheDocument();
  });

  it('says a blocking row could not be read, not that it conflicts', async () => {
    service.preview.mockResolvedValue(
      preview({
        blocked: true,
        resources: [
          resource({ state: 'unverifiable' }),
          resource({ name: 'b' }),
        ],
      }),
    );
    renderDialog();
    expect(
      await screen.findByText(
        '1 resource could not be checked because you cannot read it in this namespace, so the install cannot start. Contact the platform team.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Remove the conflict/)).toBeNull();
  });

  it('names conflicts and unreadable rows separately', async () => {
    service.preview.mockResolvedValue(
      preview({
        blocked: true,
        resources: [
          resource({ name: 'a', state: 'conflict-unmanaged' }),
          resource({ name: 'b', state: 'unverifiable' }),
          resource({ name: 'c', state: 'unverifiable' }),
        ],
      }),
    );
    renderDialog();
    expect(
      await screen.findByText(/^1 resource cannot be installed as it is/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        /^2 resources could not be checked because you cannot read them/,
      ),
    ).toBeInTheDocument();
  });

  it('warns about unreadable rows the server lets through', async () => {
    service.preview.mockResolvedValue(
      preview({ resources: [resource({ state: 'unverifiable' })] }),
    );
    renderDialog();
    expect(
      await screen.findByText(
        '1 resource could not be checked because you cannot read it, so conflicts cannot be ruled out.',
      ),
    ).toBeInTheDocument();
  });

  it('shows the state of an item that already has an install', async () => {
    service.preview.mockRejectedValue(
      new APIError('conflict', 409, {
        detail: {
          code: 'already-installed',
          message: 'fixture-ok is installed',
          record: { release: 'fixture-ok', state: 'failed', events: [] },
        },
      }),
    );
    renderDialog();
    expect(
      await screen.findByText(
        'This item already has an install in this namespace (failed).',
      ),
    ).toBeInTheDocument();
  });

  it('shows the message of the server when the preview fails', async () => {
    service.preview.mockRejectedValue(
      new APIError('bad gateway', 502, {
        detail: {
          code: 'chart-unavailable',
          message: 'registry.local:5000 did not answer',
        },
      }),
    );
    renderDialog();
    expect(
      await screen.findByText(
        'Could not prepare the install: registry.local:5000 did not answer',
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText('The install could not be prepared.'),
    ).toBeInTheDocument();
    expect(
      screen.queryByText('These resources will be created in your namespace.'),
    ).toBeNull();
  });

  it('offers the install command when the preview fails', async () => {
    service.getCapability.mockResolvedValue({ enabled: true });
    service.list.mockResolvedValue([]);
    service.preview.mockRejectedValue(
      new APIError('unprocessable', 422, {
        detail: {
          code: 'registry-not-allowed',
          message: 'oci://evil.example is not in the allowlist',
        },
      }),
    );
    const onShowCommand = vi.fn();
    const store = createStore();
    store.set(storedIsMarketplaceInstallEnabledAtom, true);
    render(
      <Provider store={store}>
        <QueryClientProvider client={new QueryClient()}>
          <MarketplaceInstallDialog
            item={item}
            open
            onOpenChange={vi.fn()}
            onShowCommand={onShowCommand}
          />
        </QueryClientProvider>
      </Provider>,
    );

    await userEvent.click(
      await screen.findByRole('button', { name: 'Show the install command' }),
    );

    expect(onShowCommand).toHaveBeenCalledWith(
      'The dashboard could not prepare this install: oci://evil.example is not in the allowlist',
    );
  });

  it('warns when another item is installing in the namespace', async () => {
    service.preview.mockResolvedValue(preview());
    renderDialog([
      {
        release: 'fixture-slow',
        itemName: 'fixture-slow',
        source: 'fixtures',
        state: 'installing',
        events: [],
      },
    ]);
    await waitFor(() => expect(service.list).toHaveBeenCalled());
    expect(
      await screen.findByText(/^Installing fixture-slow\. One install runs/),
    ).toBeInTheDocument();
  });
});
