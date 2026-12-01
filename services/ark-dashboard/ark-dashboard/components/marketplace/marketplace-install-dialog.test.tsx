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

vi.mock('@/lib/hooks/use-namespaced-navigation', () => ({
  useNamespacedNavigation: () => ({ push: vi.fn() }),
}));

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
  const tree = (isOpen: boolean) => (
    <Provider store={store}>
      <QueryClientProvider client={queryClient}>
        <MarketplaceInstallDialog
          item={item}
          open={isOpen}
          onOpenChange={vi.fn()}
        />
      </QueryClientProvider>
    </Provider>
  );
  const view = render(tree(open));
  return { ...view, setOpen: (isOpen: boolean) => view.rerender(tree(isOpen)) };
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

describe('MarketplaceInstallDialog install', () => {
  beforeEach(() => vi.clearAllMocks());

  function installing(
    overrides: Partial<MarketplaceInstallRecord> = {},
  ): MarketplaceInstallRecord {
    return {
      release: 'fixture-ok',
      itemName: 'fixture-ok',
      source: 'fixtures',
      state: 'installing',
      stage: 'resolve',
      events: [],
      ...overrides,
    };
  }

  async function clickInstall() {
    const user = userEvent.setup();
    const button = await screen.findByRole('button', { name: /^install$/i });
    await waitFor(() => expect(button).toBeEnabled());
    await user.click(button);
  }

  function rejectStart(status: number, code: string, message = code) {
    service.start.mockRejectedValue(
      new APIError(message, status, { detail: { code, message } }),
    );
  }

  it('starts with the digest of the preview and follows the server', async () => {
    service.preview.mockResolvedValue(preview());
    service.start.mockResolvedValue(installing());
    renderDialog();
    service.list
      .mockResolvedValueOnce([])
      .mockResolvedValue([installing({ stage: 'apply' })]);

    await clickInstall();

    expect(service.start).toHaveBeenCalledWith(
      'tenant-a',
      'fixture-ok',
      'fixtures',
      DIGEST,
    );
    expect(
      await screen.findByText(
        'Installing. You can close this, it keeps running.',
      ),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(
        screen.getByText('Creating resources').closest('li'),
      ).toHaveAttribute('data-state', 'running'),
    );
  });

  it('shows the current stage when opened during an install', async () => {
    renderDialog([installing({ stage: 'apply' })]);
    expect(
      await screen.findByText(
        'Installing. You can close this, it keeps running.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByText('Resolving chart').closest('li')).toHaveAttribute(
      'data-state',
      'done',
    );
    expect(service.preview).not.toHaveBeenCalled();
  });

  it('shows timed-out only when the server reports it', async () => {
    renderDialog([installing({ state: 'timed-out', failedStage: 'ready' })]);
    expect(
      await screen.findByText(
        'The install did not finish in time and was stopped. Contact the platform team.',
      ),
    ).toBeInTheDocument();
  });

  it('names the stage that failed', async () => {
    renderDialog([installing({ state: 'failed', failedStage: 'apply' })]);
    expect(
      await screen.findByText(
        'The install failed while creating resources. Contact the platform team.',
      ),
    ).toBeInTheDocument();
  });

  it.each([
    [
      'preview-expired',
      'The preview expired. Review it again before installing.',
    ],
    [
      'conflicts-changed',
      'Something in the namespace changed since the preview. Review it again before installing.',
    ],
  ])('previews again after %s', async (code, message) => {
    service.preview.mockResolvedValue(preview());
    rejectStart(409, code);
    renderDialog();

    await clickInstall();

    expect(await screen.findByText(message)).toBeInTheDocument();
    await waitFor(() => expect(service.preview).toHaveBeenCalledTimes(2));
  });

  it('waits for the server after busy instead of posting again', async () => {
    service.preview.mockResolvedValue(preview());
    rejectStart(503, 'busy');
    renderDialog();

    await clickInstall();

    expect(
      await screen.findByText(
        'The install is taking a while to start. Its progress will show here.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^install$/i })).toBeDisabled();
    expect(service.start).toHaveBeenCalledTimes(1);
  });

  it('names the install that holds the namespace', async () => {
    service.preview.mockResolvedValue(preview());
    rejectStart(
      409,
      'another-install-active',
      'fixture-slow is being installed in tenant-a',
    );
    renderDialog();

    await clickInstall();

    expect(
      await screen.findByText('fixture-slow is being installed in tenant-a'),
    ).toBeInTheDocument();
  });

  it('shows the server message for other errors', async () => {
    service.preview.mockResolvedValue(preview());
    rejectStart(502, 'cluster-error', 'Kubernetes API answered 500');
    renderDialog();

    await clickInstall();

    expect(
      await screen.findByText(
        'The install did not start: Kubernetes API answered 500. Contact the platform team.',
      ),
    ).toBeInTheDocument();
  });

  it('cannot start a blocked preview or while another item installs', async () => {
    service.preview.mockResolvedValue(preview({ blocked: true }));
    renderDialog();
    await screen.findByText('This install cannot proceed as it is.');
    expect(screen.getByRole('button', { name: /^install$/i })).toBeDisabled();
  });

  it('cannot start while another item installs', async () => {
    service.preview.mockResolvedValue(preview());
    renderDialog([
      installing({ release: 'fixture-slow', itemName: 'fixture-slow' }),
    ]);
    await screen.findByText(/^Installing fixture-slow\. One install runs/);
    expect(screen.getByRole('button', { name: /^install$/i })).toBeDisabled();
  });

  it('treats another item with the same release as another install', async () => {
    service.preview.mockResolvedValue(preview());
    renderDialog([installing({ source: 'internal', itemName: 'fork' })]);
    await screen.findByText(/^Installing fork\. One install runs/);
    expect(screen.getByRole('button', { name: /^install$/i })).toBeDisabled();
  });

  it('does not take a failure at the ready stage for a time-out', async () => {
    renderDialog([installing({ state: 'failed', failedStage: 'ready' })]);
    expect(
      await screen.findByText(
        'The install failed while waiting for resources to become ready. Contact the platform team.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/did not finish in time/)).toBeNull();
  });

  it('shows no error when the server says the item is already installed', async () => {
    service.preview.mockResolvedValue(preview());
    rejectStart(409, 'already-installed');
    renderDialog();

    await clickInstall();

    await waitFor(() => expect(service.start).toHaveBeenCalled());
    expect(screen.queryByText(/did not start/)).toBeNull();
  });

  it('follows the 202 record when the list still says installable', async () => {
    service.preview.mockResolvedValue(preview());
    service.start.mockResolvedValue(installing());
    renderDialog([installing({ state: 'installable', stage: null })]);

    await clickInstall();

    expect(
      await screen.findByText(
        'Installing. You can close this, it keeps running.',
      ),
    ).toBeInTheDocument();
  });

  it('treats a start without an answer like busy', async () => {
    service.preview.mockResolvedValue(preview());
    service.start.mockRejectedValue(new APIError('Gateway Timeout', 504, ''));
    renderDialog();

    await clickInstall();

    expect(
      await screen.findByText(
        'The install is taking a while to start. Its progress will show here.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^install$/i })).toBeDisabled();
  });

  it('reads the list again after busy until the install shows up', async () => {
    service.preview.mockResolvedValue(preview());
    rejectStart(503, 'busy');
    renderDialog();

    await clickInstall();
    await screen.findByText(/taking a while to start/);
    const calls = service.list.mock.calls.length;
    service.list.mockResolvedValue([installing({ stage: 'apply' })]);

    expect(
      await screen.findByText(
        'Installing. You can close this, it keeps running.',
        {},
        { timeout: 5000 },
      ),
    ).toBeInTheDocument();
    expect(service.list.mock.calls.length).toBeGreaterThan(calls);
    expect(screen.queryByText(/taking a while to start/)).toBeNull();
  });

  it('lets the user try again when busy left no install behind', async () => {
    service.preview.mockResolvedValue(preview());
    rejectStart(503, 'busy');
    renderDialog();

    await clickInstall();
    await screen.findByText(/taking a while to start/);
    expect(screen.getByRole('button', { name: /^install$/i })).toBeDisabled();

    expect(
      await screen.findByText(
        /The install has not started yet/,
        {},
        { timeout: 10000 },
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/taking a while to start/)).toBeNull();
    expect(screen.getByRole('button', { name: /^install$/i })).toBeEnabled();
  }, 15000);

  it('clears the other-install notice once that install ends', async () => {
    service.preview.mockResolvedValue(preview());
    rejectStart(
      409,
      'another-install-active',
      'fixture-slow is being installed in tenant-a',
    );
    renderDialog();
    service.list
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        installing({ release: 'fixture-slow', itemName: 'fixture-slow' }),
      ])
      .mockResolvedValue([
        installing({
          release: 'fixture-slow',
          itemName: 'fixture-slow',
          state: 'installed',
        }),
      ]);

    await clickInstall();

    await waitFor(
      () =>
        expect(
          screen.getByRole('button', { name: /^install$/i }),
        ).toBeEnabled(),
      { timeout: 8000 },
    );
    expect(
      screen.queryByText('fixture-slow is being installed in tenant-a'),
    ).toBeNull();
  }, 12000);

  it('starts fresh when reopened after busy', async () => {
    service.preview.mockResolvedValue(preview());
    rejectStart(503, 'busy');
    const { setOpen } = renderDialog();

    await clickInstall();
    await screen.findByText(/taking a while to start/);

    setOpen(false);
    setOpen(true);

    const button = await screen.findByRole('button', { name: /^install$/i });
    await waitFor(() => expect(button).toBeEnabled());
    expect(screen.queryByText(/taking a while to start/)).toBeNull();
  });

  it('previews even when the install state cannot be read', async () => {
    service.preview.mockResolvedValue(preview());
    service.getCapability.mockResolvedValue({ enabled: true });
    renderDialog();
    service.list.mockRejectedValue(
      new APIError('Forbidden', 403, {
        detail: { code: 'not-permitted', message: 'cannot list jobs' },
      }),
    );

    expect(
      await screen.findByText(
        'Could not read the install state of this namespace: cannot list jobs',
      ),
    ).toBeInTheDocument();
    expect(await screen.findByText('fixture-ok-config')).toBeInTheDocument();
  });

  it('drops the final period of server messages', async () => {
    service.preview.mockResolvedValue(preview());
    rejectStart(
      409,
      'foreign-job',
      'Job marketplace-install-fixture-ok is not ours.',
    );
    renderDialog();

    await clickInstall();

    expect(
      await screen.findByText(
        'The install did not start: Job marketplace-install-fixture-ok is not ours. Contact the platform team.',
      ),
    ).toBeInTheDocument();
  });

  it('remembers the previewed resources of an install it started', async () => {
    localStorage.clear();
    service.preview.mockResolvedValue(preview());
    service.start.mockResolvedValue(installing());
    renderDialog();

    await clickInstall();

    await waitFor(() =>
      expect(
        JSON.parse(localStorage.getItem('marketplace-install-memo') ?? '{}'),
      ).toEqual({
        'tenant-a/fixture-ok': {
          digest: DIGEST,
          resources: [{ kind: 'ConfigMap', name: 'fixture-ok-config' }],
          watching: true,
        },
      }),
    );
  });

  it('remembers nothing when the install did not start', async () => {
    localStorage.clear();
    service.preview.mockResolvedValue(preview());
    rejectStart(409, 'foreign-job', 'Job is not ours');
    renderDialog();

    await clickInstall();
    await screen.findByText(/The install did not start/);

    expect(localStorage.getItem('marketplace-install-memo')).toBeNull();
  });

  it('remembers the resources after busy, since the Job may have started', async () => {
    localStorage.clear();
    service.preview.mockResolvedValue(preview());
    rejectStart(503, 'busy');
    renderDialog();

    await clickInstall();
    await screen.findByText(/taking a while to start/);

    expect(
      JSON.parse(localStorage.getItem('marketplace-install-memo') ?? '{}'),
    ).toEqual({
      'tenant-a/fixture-ok': {
        digest: DIGEST,
        resources: [{ kind: 'ConfigMap', name: 'fixture-ok-config' }],
        watching: true,
      },
    });
    localStorage.clear();
  });

  it('shows no result while the install is running', async () => {
    renderDialog([installing({ installedBy: 'alice@example.com' })]);
    await screen.findByText(
      'Installing. You can close this, it keeps running.',
    );
    expect(screen.queryByText(/Installed by/)).toBeNull();
  });

  it('ignores resources remembered for another chart digest', async () => {
    localStorage.setItem(
      'marketplace-install-memo',
      JSON.stringify({
        'tenant-a/fixture-ok': {
          digest: 'sha256:old',
          resources: [{ kind: 'ConfigMap', name: 'old-config' }],
        },
      }),
    );
    renderDialog([
      installing({ state: 'installed', stage: null, digest: DIGEST }),
    ]);
    await screen.findByText('Fixture OK installed');
    expect(screen.queryByText('old-config')).toBeNull();
    localStorage.clear();
  });

  it('retires the sidebar result once the outcome is seen here', async () => {
    localStorage.setItem(
      'marketplace-install-memo',
      JSON.stringify({ 'tenant-a/fixture-ok': { watching: true } }),
    );
    renderDialog([installing({ state: 'failed', failedStage: 'apply' })]);
    await screen.findByText(/failed while creating resources/);
    await waitFor(() =>
      expect(
        JSON.parse(localStorage.getItem('marketplace-install-memo') ?? '{}'),
      ).toEqual({ 'tenant-a/fixture-ok': { watching: false } }),
    );
    localStorage.clear();
  });

  it('shows the remembered resources once installed', async () => {
    localStorage.setItem(
      'marketplace-install-memo',
      JSON.stringify({
        'tenant-a/fixture-ok': {
          digest: DIGEST,
          resources: [{ kind: 'ConfigMap', name: 'fixture-ok-config' }],
        },
      }),
    );
    renderDialog([
      installing({ state: 'installed', stage: null, digest: DIGEST }),
    ]);
    expect(await screen.findByText('Fixture OK installed')).toBeInTheDocument();
    expect(screen.getByText('fixture-ok-config')).toBeInTheDocument();
    expect(screen.getByText('Created')).toBeInTheDocument();
    localStorage.clear();
  });
});
