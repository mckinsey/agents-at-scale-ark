import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Provider, createStore } from 'jotai';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { storedIsMarketplaceInstallEnabledAtom } from '@/atoms/experimental-features';
import {
  type InstallMemos,
  marketplaceInstallMemoAtom,
} from '@/atoms/marketplace-install';
import { MarketplaceInstallIndicator } from '@/components/marketplace/marketplace-install-indicator';
import { SidebarMenu, SidebarProvider } from '@/components/ui/sidebar';
import type { MarketplaceInstallRecord } from '@/lib/services/marketplace-installs';
import { useMarketplaceInstallRecords } from '@/lib/services/marketplace-installs-hooks';

vi.mock('@/lib/services/marketplace-installs-hooks', () => ({
  useMarketplaceInstallRecords: vi.fn(),
  useMarketplaceInstall: () => ({ data: undefined }),
}));

vi.mock('@/lib/hooks/use-namespaced-navigation', () => ({
  useNamespacedNavigation: () => ({ push }),
}));

vi.mock('@/providers/NamespaceProvider', () => ({
  useNamespace: () => ({ namespace: 'tenant-a', readOnlyMode: false }),
}));

const records = vi.mocked(useMarketplaceInstallRecords);
const push = vi.fn();

function record(
  state: MarketplaceInstallRecord['state'],
  release: string,
  overrides: Partial<MarketplaceInstallRecord> = {},
): MarketplaceInstallRecord {
  return {
    release,
    itemName: release,
    source: 'fixtures',
    state,
    events: [],
    ...overrides,
  };
}

function renderIndicator(flag = true, memo: InstallMemos = {}) {
  const store = createStore();
  store.set(storedIsMarketplaceInstallEnabledAtom, flag);
  store.set(marketplaceInstallMemoAtom, memo);
  render(
    <Provider store={store}>
      <QueryClientProvider client={new QueryClient()}>
        <SidebarProvider>
          <SidebarMenu>
            <MarketplaceInstallIndicator />
          </SidebarMenu>
        </SidebarProvider>
      </QueryClientProvider>
    </Provider>,
  );
  return store;
}

describe('MarketplaceInstallIndicator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it('shows nothing while the setting is off', () => {
    records.mockReturnValue([record('installing', 'fixture-slow')]);
    renderIndicator(false);
    expect(records).not.toHaveBeenCalled();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('shows the install running in the namespace, whoever started it', async () => {
    const user = userEvent.setup();
    records.mockReturnValue([
      record('installing', 'fixture-slow', { stage: 'apply' }),
    ]);
    renderIndicator();

    await user.click(
      screen.getByRole('button', {
        name: 'Installing fixture-slow. Show progress.',
      }),
    );

    expect(
      await screen.findByText(
        'Creating resources. This continues if you navigate away.',
      ),
    ).toBeInTheDocument();
  });

  it('prefers a running install over a finished one', () => {
    records.mockReturnValue([
      record('failed', 'fixture-fail'),
      record('installing', 'fixture-slow'),
    ]);
    renderIndicator(true, { 'tenant-a/fixture-fail': { watching: true } });
    expect(
      screen.getByRole('button', { name: /Installing fixture-slow/ }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/fixture-fail/)).not.toBeInTheDocument();
  });

  it('hides results this browser never saw running', () => {
    records.mockReturnValue([record('installed', 'fixture-ok')]);
    renderIndicator();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('keeps a watched result until it is opened', async () => {
    const user = userEvent.setup();
    records.mockReturnValue([
      record('timed-out', 'fixture-slow', { failedStage: 'ready' }),
    ]);
    const store = renderIndicator(true, {
      'tenant-a/fixture-slow': {
        digest: 'sha256:a',
        resources: [{ kind: 'Agent', name: 'kyc' }],
        watching: true,
      },
    });

    await user.click(
      screen.getByRole('button', {
        name: 'fixture-slow timed out. Show result.',
      }),
    );
    expect(
      await screen.findByText(/did not finish in time/),
    ).toBeInTheDocument();

    const closeButtons = screen.getAllByRole('button', { name: 'Close' });
    await user.click(closeButtons[closeButtons.length - 1]);

    expect(store.get(marketplaceInstallMemoAtom)).toEqual({
      'tenant-a/fixture-slow': {
        digest: 'sha256:a',
        resources: [{ kind: 'Agent', name: 'kyc' }],
        watching: false,
      },
    });
    expect(
      screen.queryByRole('button', { name: /fixture-slow\. Show result/ }),
    ).not.toBeInTheDocument();
  });

  it('links the resources of an install this browser started', async () => {
    const user = userEvent.setup();
    records.mockReturnValue([
      record('installed', 'kyc', { digest: 'sha256:a' }),
    ]);
    const store = renderIndicator(true, {
      'tenant-a/kyc': {
        digest: 'sha256:a',
        resources: [{ kind: 'Agent', name: 'kyc' }],
        watching: true,
      },
    });

    await user.click(
      screen.getByRole('button', { name: 'kyc installed. Show result.' }),
    );
    await user.click(
      await screen.findByRole('button', { name: /open in studio/i }),
    );

    expect(push).toHaveBeenCalledWith('/agents/kyc');
    expect(
      store.get(marketplaceInstallMemoAtom)['tenant-a/kyc']?.watching,
    ).toBe(false);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
