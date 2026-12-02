import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { Provider, createStore } from 'jotai';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { storedIsMarketplaceInstallEnabledAtom } from '@/atoms/experimental-features';
import { APIError } from '@/lib/api/errors';
import type * as MarketplaceInstalls from '@/lib/services/marketplace-installs';
import {
  type MarketplaceInstallRecord,
  marketplaceInstallsService,
} from '@/lib/services/marketplace-installs';
import {
  MARKETPLACE_INSTALL_POLL_INTERVAL_MS,
  installPollInterval,
  useMarketplaceInstallCapability,
  useMarketplaceInstallRecords,
  useMarketplaceInstalls,
  usePreviewMarketplaceInstall,
  useStartMarketplaceInstall,
} from '@/lib/services/marketplace-installs-hooks';

vi.mock('@/providers/NamespaceProvider', () => ({
  useNamespace: () => ({ namespace: 'team-a', readOnlyMode: false }),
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
  state: MarketplaceInstallRecord['state'],
): MarketplaceInstallRecord {
  return { release: 'phoenix', state, events: [] };
}

function createWrapper(flagEnabled: boolean) {
  const store = createStore();
  store.set(storedIsMarketplaceInstallEnabledAtom, flagEnabled);
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </Provider>
  );
  return { wrapper, queryClient, store };
}

describe('installPollInterval', () => {
  it('polls only while a record is installing', () => {
    expect(installPollInterval(undefined)).toBe(false);
    expect(installPollInterval([])).toBe(false);
    expect(installPollInterval([record('installed'), record('failed')])).toBe(
      false,
    );
    expect(
      installPollInterval([record('installed'), record('installing')]),
    ).toBe(MARKETPLACE_INSTALL_POLL_INTERVAL_MS);
  });
});

async function flush(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe('marketplace install polling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    service.getCapability.mockResolvedValue({ enabled: true });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('stops polling once nothing is installing', async () => {
    service.list.mockResolvedValue([record('installed')]);
    const { wrapper } = createWrapper(true);
    renderHook(() => useMarketplaceInstalls(), { wrapper });
    await flush(100);
    expect(service.list).toHaveBeenCalledTimes(1);

    await flush(MARKETPLACE_INSTALL_POLL_INTERVAL_MS * 3);
    expect(service.list).toHaveBeenCalledTimes(1);
  });

  it('keeps polling while installing, for as long as it lasts', async () => {
    service.list.mockResolvedValue([record('installing')]);
    const { wrapper } = createWrapper(true);
    const { result } = renderHook(() => useMarketplaceInstalls(), { wrapper });
    await flush(100);

    await flush(20 * 60 * 1000);
    expect(service.list.mock.calls.length).toBeGreaterThan(300);
    expect(result.current.data).toEqual([record('installing')]);
  });

  it('polls on request even without an installing record', async () => {
    service.list.mockResolvedValue([]);
    const { wrapper } = createWrapper(true);
    renderHook(() => useMarketplaceInstalls({ poll: true }), { wrapper });
    await flush(100);
    await flush(MARKETPLACE_INSTALL_POLL_INTERVAL_MS * 2);
    expect(service.list).toHaveBeenCalledTimes(3);
  });

  it('hides records when the setting is turned off', async () => {
    service.list.mockResolvedValue([record('installing')]);
    const { wrapper, store } = createWrapper(true);
    const { result } = renderHook(() => useMarketplaceInstallRecords(), {
      wrapper,
    });
    await flush(100);
    expect(result.current).toEqual([record('installing')]);

    act(() => store.set(storedIsMarketplaceInstallEnabledAtom, false));
    await flush(100);
    expect(result.current).toBeUndefined();
  });

  it('hides records when the capability turns off in the same session', async () => {
    service.list.mockResolvedValue([record('installed')]);
    const { wrapper, queryClient } = createWrapper(true);
    const { result } = renderHook(() => useMarketplaceInstallRecords(), {
      wrapper,
    });
    await flush(100);
    expect(result.current).toEqual([record('installed')]);

    service.getCapability.mockResolvedValue({
      enabled: false,
      reason: 'policy-missing',
    });
    await act(async () => {
      await queryClient.refetchQueries({
        queryKey: ['marketplace-install-capability'],
      });
    });
    await flush(100);
    expect(service.getCapability).toHaveBeenCalledTimes(2);
    expect(result.current).toBeUndefined();
  });

  it('stops everything when the setting is turned off', async () => {
    service.list.mockResolvedValue([record('installing')]);
    const { wrapper, store } = createWrapper(true);
    const { result } = renderHook(() => useMarketplaceInstalls(), {
      wrapper,
    });
    await flush(100);
    expect(result.current.data).toEqual([record('installing')]);
    const calls = service.list.mock.calls.length;

    act(() => store.set(storedIsMarketplaceInstallEnabledAtom, false));
    await flush(MARKETPLACE_INSTALL_POLL_INTERVAL_MS * 3);

    expect(service.list).toHaveBeenCalledTimes(calls);
  });
});

describe('marketplace install hooks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it('keys queries by namespace last', async () => {
    service.getCapability.mockResolvedValue({ enabled: true });
    service.list.mockResolvedValue([]);
    const { wrapper, queryClient } = createWrapper(true);
    const { result } = renderHook(() => useMarketplaceInstalls(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    const keys = queryClient
      .getQueryCache()
      .getAll()
      .map(query => query.queryKey);
    expect(keys).toEqual(
      expect.arrayContaining([
        ['marketplace-install-capability', 'team-a'],
        ['marketplace-installs', 'team-a'],
      ]),
    );
  });

  it('reads the list again on page entry only when asked', async () => {
    service.getCapability.mockResolvedValue({ enabled: true });
    service.list.mockResolvedValue([]);
    const { wrapper } = createWrapper(true);
    const first = renderHook(() => useMarketplaceInstalls(), { wrapper });
    await waitFor(() => expect(first.result.current.isSuccess).toBe(true));

    renderHook(() => useMarketplaceInstalls(), { wrapper });
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });
    expect(service.list).toHaveBeenCalledTimes(1);

    renderHook(() => useMarketplaceInstalls({ refetchOnEntry: true }), {
      wrapper,
    });
    await waitFor(() => expect(service.list).toHaveBeenCalledTimes(2));
  });

  it('refreshes the list when the preview finds an install', async () => {
    service.preview.mockRejectedValue(
      new APIError('conflict', 409, {
        detail: { code: 'already-installed', message: 'installed' },
      }),
    );
    const { wrapper, queryClient } = createWrapper(true);
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(() => usePreviewMarketplaceInstall(), {
      wrapper,
    });
    await act(async () => {
      await result.current
        .mutateAsync({ name: 'phoenix', source: 'official' })
        .catch(() => undefined);
    });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ['marketplace-installs'],
    });
  });

  it('sends no request while the experimental setting is off', async () => {
    const { wrapper } = createWrapper(false);
    const { result } = renderHook(
      () => ({
        capability: useMarketplaceInstallCapability(),
        installs: useMarketplaceInstalls(),
      }),
      { wrapper },
    );
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 50));
    });
    expect(result.current.capability.fetchStatus).toBe('idle');
    expect(result.current.installs.fetchStatus).toBe('idle');
    expect(service.getCapability).not.toHaveBeenCalled();
    expect(service.list).not.toHaveBeenCalled();
  });

  it('asks for the capability of the namespace with the setting on', async () => {
    service.getCapability.mockResolvedValue({
      enabled: false,
      reason: 'namespace-not-enabled',
    });
    const { wrapper } = createWrapper(true);
    const { result } = renderHook(() => useMarketplaceInstallCapability(), {
      wrapper,
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(service.getCapability).toHaveBeenCalledWith('team-a');
  });

  it('does not list installs when the capability is off', async () => {
    service.getCapability.mockResolvedValue({
      enabled: false,
      reason: 'not-permitted',
    });
    const { wrapper } = createWrapper(true);
    const { result } = renderHook(
      () => ({
        capability: useMarketplaceInstallCapability(),
        installs: useMarketplaceInstalls(),
      }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.capability.isSuccess).toBe(true));
    expect(result.current.installs.fetchStatus).toBe('idle');
    expect(service.list).not.toHaveBeenCalled();
  });

  it('lists installs of the namespace when the capability is on', async () => {
    service.getCapability.mockResolvedValue({ enabled: true });
    service.list.mockResolvedValue([record('installed')]);
    const { wrapper } = createWrapper(true);
    const { result } = renderHook(() => useMarketplaceInstalls(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(service.list).toHaveBeenCalledWith('team-a');
    expect(result.current.data).toEqual([record('installed')]);
  });

  it('asks for the capability again when the namespace stops being enabled', async () => {
    service.getCapability.mockResolvedValue({ enabled: true });
    service.list.mockRejectedValue(
      new APIError('conflict', 409, {
        detail: { code: 'namespace-not-enabled', message: 'not enabled' },
      }),
    );
    const { wrapper } = createWrapper(true);
    const { result } = renderHook(() => useMarketplaceInstalls(), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    await waitFor(() =>
      expect(service.getCapability.mock.calls.length).toBeGreaterThan(1),
    );
  });

  it('exposes records only while the capability is on', async () => {
    service.getCapability.mockResolvedValue({ enabled: true });
    service.list.mockResolvedValue([record('installed')]);
    const { wrapper } = createWrapper(true);
    const { result } = renderHook(() => useMarketplaceInstallRecords(), {
      wrapper,
    });
    await waitFor(() => expect(result.current).toEqual([record('installed')]));

    service.getCapability.mockResolvedValue({
      enabled: false,
      reason: 'policy-missing',
    });
    const off = createWrapper(true);
    const { result: offResult } = renderHook(
      () => useMarketplaceInstallRecords(),
      { wrapper: off.wrapper },
    );
    await waitFor(() => expect(service.getCapability).toHaveBeenCalledTimes(2));
    expect(offResult.current).toBeUndefined();
  });

  it('previews and starts installs in the namespace and refreshes the list', async () => {
    service.preview.mockResolvedValue({} as never);
    service.start.mockResolvedValue(record('installing'));
    const { wrapper, queryClient } = createWrapper(true);
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const { result } = renderHook(
      () => ({
        preview: usePreviewMarketplaceInstall(),
        start: useStartMarketplaceInstall(),
      }),
      { wrapper },
    );

    await act(() =>
      result.current.preview.mutateAsync({
        name: 'phoenix',
        source: 'official',
      }),
    );
    expect(service.preview).toHaveBeenCalledWith(
      'team-a',
      'phoenix',
      'official',
    );

    await act(() =>
      result.current.start.mutateAsync({
        name: 'phoenix',
        source: 'official',
        digest: 'sha256:abc',
      }),
    );
    expect(service.start).toHaveBeenCalledWith(
      'team-a',
      'phoenix',
      'official',
      'sha256:abc',
    );
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ['marketplace-installs'],
    });
  });
});
