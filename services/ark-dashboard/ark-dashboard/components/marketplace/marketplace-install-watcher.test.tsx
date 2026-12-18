import { render } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { storedIsMarketplaceInstallEnabledAtom } from '@/atoms/experimental-features';
import { marketplaceInstallMemoAtom } from '@/atoms/marketplace-install';
import {
  MarketplaceInstallWatcher,
  updateMemos,
} from '@/components/marketplace/marketplace-install-watcher';
import { toast } from '@/components/ui/sonner';
import type { MarketplaceInstallRecord } from '@/lib/services/marketplace-installs';
import { useMarketplaceInstallRecords } from '@/lib/services/marketplace-installs-hooks';

vi.mock('@/components/ui/sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@/lib/services/marketplace-installs-hooks', () => ({
  useMarketplaceInstallRecords: vi.fn(),
}));

vi.mock('@/lib/hooks/use-namespaced-navigation', () => ({
  useNamespacedNavigation: () => ({ push: vi.fn() }),
}));

vi.mock('@/providers/NamespaceProvider', () => ({
  useNamespace: () => ({ namespace: 'tenant-a', readOnlyMode: false }),
}));

const records = vi.mocked(useMarketplaceInstallRecords);

function record(
  state: MarketplaceInstallRecord['state'],
  release = 'fixture-ok',
  digest = 'sha256:a',
): MarketplaceInstallRecord {
  return {
    release,
    itemName: release,
    source: 'fixtures',
    state,
    digest,
    events: [],
  };
}

function renderWatcher(flag = true) {
  const store = createStore();
  store.set(storedIsMarketplaceInstallEnabledAtom, flag);
  const view = render(
    <Provider store={store}>
      <MarketplaceInstallWatcher />
    </Provider>,
  );
  const rerender = () =>
    view.rerender(
      <Provider store={store}>
        <MarketplaceInstallWatcher />
      </Provider>,
    );
  return { store, rerender };
}

describe('MarketplaceInstallWatcher', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it('mounts nothing while the setting is off', () => {
    records.mockReturnValue([record('installing')]);
    renderWatcher(false);
    expect(records).not.toHaveBeenCalled();
  });

  it('does not announce installs that were already finished', () => {
    records.mockReturnValue([record('installed'), record('failed', 'other')]);
    renderWatcher();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('announces an install that finishes while watched, once', () => {
    records.mockReturnValue([record('installing')]);
    const { rerender } = renderWatcher();

    records.mockReturnValue([record('installed')]);
    rerender();
    rerender();

    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith(
      'fixture-ok installed',
      expect.anything(),
    );
  });

  it.each([
    [
      'timed-out',
      'fixture-ok timed out before finishing. Contact the platform team.',
    ],
    ['failed', 'fixture-ok failed to install. Contact the platform team.'],
  ] as const)('announces a %s install as an error', (state, message) => {
    records.mockReturnValue([record('installing')]);
    const { rerender } = renderWatcher();

    records.mockReturnValue([record(state)]);
    rerender();

    expect(toast.error).toHaveBeenCalledWith(message, { duration: 8000 });
  });

  it('stays quiet when an install becomes platform managed', () => {
    records.mockReturnValue([record('installing')]);
    const { rerender } = renderWatcher();

    records.mockReturnValue([record('platform-managed')]);
    rerender();

    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('stays quiet when the install disappears', () => {
    records.mockReturnValue([record('installing')]);
    const { rerender } = renderWatcher();

    records.mockReturnValue([record('installable')]);
    rerender();

    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('marks a running install as one to show the result of', () => {
    records.mockReturnValue([record('installing')]);
    const { store } = renderWatcher();
    expect(store.get(marketplaceInstallMemoAtom)).toEqual({
      'tenant-a/fixture-ok': { digest: 'sha256:a', watching: true },
    });
  });
});

describe('updateMemos', () => {
  const resources = [{ kind: 'Agent', name: 'kyc' }];

  it('watches a reinstall of a release whose result was already seen', () => {
    const current = {
      'tenant-a/fixture-ok': { digest: 'sha256:a', resources, watching: false },
    };
    expect(updateMemos(current, 'tenant-a', [record('installing')])).toEqual({
      'tenant-a/fixture-ok': { digest: 'sha256:a', resources, watching: true },
    });
  });

  it('drops resources remembered for another chart digest', () => {
    const current = {
      'tenant-a/fixture-ok': { digest: 'sha256:old', resources },
    };
    expect(updateMemos(current, 'tenant-a', [record('installing')])).toEqual({
      'tenant-a/fixture-ok': { digest: 'sha256:a', watching: true },
    });
  });

  it('forgets seen installs that are gone, in this namespace only', () => {
    const current = {
      'tenant-a/gone': { digest: 'sha256:a', watching: false },
      'tenant-a/started': { digest: 'sha256:a', resources, watching: true },
      'tenant-b/other': { digest: 'sha256:a', watching: false },
    };
    expect(updateMemos(current, 'tenant-a', [])).toEqual({
      'tenant-a/started': { digest: 'sha256:a', resources, watching: true },
      'tenant-b/other': { digest: 'sha256:a', watching: false },
    });
  });

  it('returns the same object when nothing changes', () => {
    const current = {
      'tenant-a/fixture-ok': { digest: 'sha256:a', watching: true },
    };
    expect(updateMemos(current, 'tenant-a', [record('installing')])).toBe(
      current,
    );
  });
});
