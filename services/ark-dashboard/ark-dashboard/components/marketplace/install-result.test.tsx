import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  InstallResult,
  UNTRUSTED_OUTPUT_NOTE,
  rememberedResources,
} from '@/components/marketplace/install-result';
import type * as MarketplaceInstalls from '@/lib/services/marketplace-installs';
import {
  type MarketplaceInstallRecord,
  marketplaceInstallsService,
} from '@/lib/services/marketplace-installs';

const push = vi.fn();
const onNavigate = vi.fn();

vi.mock('@/lib/hooks/use-namespaced-navigation', () => ({
  useNamespacedNavigation: () => ({ push }),
}));

vi.mock('@/providers/NamespaceProvider', () => ({
  useNamespace: () => ({ namespace: 'tenant-a', readOnlyMode: false }),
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

function record(
  overrides: Partial<MarketplaceInstallRecord> = {},
): MarketplaceInstallRecord {
  return {
    release: 'fixture-ok',
    itemName: 'fixture-ok',
    source: 'fixtures',
    state: 'installed',
    events: [],
    ...overrides,
  };
}

function renderResult(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>,
  );
}

describe('InstallResult', () => {
  beforeEach(() => vi.clearAllMocks());

  it('links the created resources that have a page', async () => {
    const user = userEvent.setup();
    renderResult(
      <InstallResult
        record={record({ installedBy: 'alice@example.com' })}
        resources={[
          { kind: 'Agent', name: 'kyc' },
          { kind: 'ConfigMap', name: 'kyc-values' },
        ]}
        onNavigate={onNavigate}
      />,
    );

    expect(
      screen.getByText(/Installed by alice@example.com/),
    ).toBeInTheDocument();
    expect(screen.getByText('Created')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /open in studio/i }));
    expect(push).toHaveBeenCalledWith('/agents/kyc');
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(service.get).not.toHaveBeenCalled();
  });

  it('shows only the state when this browser has no resource list', () => {
    renderResult(<InstallResult record={record()} />);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  it('shows warning events and the log of a failed install as text', async () => {
    service.get.mockResolvedValue(
      record({
        state: 'failed',
        failedStage: 'apply',
        events: [
          {
            type: 'Warning',
            reason: 'FailedCreate',
            message: 'quota exceeded',
            objectKind: 'Job',
            objectName: 'marketplace-install-fixture-ok',
            count: 1,
          },
          {
            type: 'Normal',
            reason: 'Started',
            message: 'started',
            objectKind: 'Pod',
            objectName: 'p',
            count: 1,
          },
        ],
        log: 'Error: <script>alert(1)</script>',
      }),
    );
    renderResult(
      <InstallResult
        record={record({ state: 'failed', failedStage: 'apply' })}
      />,
    );

    expect(
      screen.getByText(
        'The install failed while creating resources. Contact the platform team.',
      ),
    ).toBeInTheDocument();
    expect(await screen.findByText(UNTRUSTED_OUTPUT_NOTE)).toBeInTheDocument();
    expect(service.get).toHaveBeenCalledWith(
      'tenant-a',
      'fixture-ok',
      'fixtures',
    );
    expect(
      screen.getByText(/FailedCreate\. quota exceeded/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Started/)).not.toBeInTheDocument();
    expect(
      screen.getByText('Error: <script>alert(1)</script>'),
    ).toBeInTheDocument();
    expect(document.querySelector('script')).toBeNull();
  });

  it('leaves out the output section when there is none', async () => {
    service.get.mockResolvedValue(record({ state: 'timed-out', events: [] }));
    renderResult(<InstallResult record={record({ state: 'timed-out' })} />);
    await waitFor(() => expect(service.get).toHaveBeenCalled());
    expect(screen.queryByText(UNTRUSTED_OUTPUT_NOTE)).not.toBeInTheDocument();
    expect(screen.getByText(/did not finish in time/)).toBeInTheDocument();
  });

  it('does not ask for details of a record without source and name', () => {
    renderResult(
      <InstallResult
        record={record({ state: 'failed', source: null, itemName: null })}
      />,
    );
    expect(service.get).not.toHaveBeenCalled();
  });

  it('lists repeated warnings with the same reason', async () => {
    const warning = {
      type: 'Warning',
      reason: 'BackOff',
      objectKind: 'Pod',
      objectName: 'p',
      count: 1,
    };
    service.get.mockResolvedValue(
      record({
        state: 'failed',
        events: [
          { ...warning, message: 'first back-off' },
          { ...warning, message: 'second back-off' },
        ],
      }),
    );
    renderResult(<InstallResult record={record({ state: 'failed' })} />);
    expect(await screen.findByText(/first back-off/)).toBeInTheDocument();
    expect(screen.getByText(/second back-off/)).toBeInTheDocument();
  });
});

describe('rememberedResources', () => {
  const resources = [{ kind: 'Agent', name: 'kyc' }];

  it('returns resources only for the same chart digest', () => {
    expect(
      rememberedResources(
        { digest: 'sha256:a', resources },
        record({ digest: 'sha256:a' }),
      ),
    ).toBe(resources);
    expect(
      rememberedResources(
        { digest: 'sha256:a', resources },
        record({ digest: 'sha256:b' }),
      ),
    ).toBeUndefined();
    expect(
      rememberedResources({ resources }, record({ digest: null })),
    ).toBeUndefined();
    expect(rememberedResources(undefined, record())).toBeUndefined();
  });
});
