import { createStore } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  MARKETPLACE_INSTALL_MEMO_KEY,
  marketplaceInstallMemoAtom,
  parseMemos,
} from '@/atoms/marketplace-install';

describe('marketplaceInstallMemoAtom', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('starts empty when the stored value is not an object', () => {
    localStorage.setItem(MARKETPLACE_INSTALL_MEMO_KEY, 'null');
    expect(createStore().get(marketplaceInstallMemoAtom)).toEqual({});
    localStorage.setItem(MARKETPLACE_INSTALL_MEMO_KEY, '[1]');
    expect(createStore().get(marketplaceInstallMemoAtom)).toEqual({});
    localStorage.setItem(MARKETPLACE_INSTALL_MEMO_KEY, '{broken');
    expect(createStore().get(marketplaceInstallMemoAtom)).toEqual({});
  });

  it('keeps working when the browser refuses to store', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    const store = createStore();
    expect(() =>
      store.set(marketplaceInstallMemoAtom, { 'ns/r': { watching: true } }),
    ).not.toThrow();
    expect(store.get(marketplaceInstallMemoAtom)).toEqual({
      'ns/r': { watching: true },
    });
  });

  it('drops entries and fields that do not have the expected shape', () => {
    expect(
      parseMemos(
        JSON.stringify({
          good: {
            digest: 'sha256:a',
            resources: [{ kind: 'Agent', name: 'kyc' }],
            watching: true,
          },
          'bad-resources': { digest: 'sha256:b', resources: 'abc' },
          'bad-items': {
            resources: [{ kind: 'Agent' }, 'x', { kind: 'Team', name: 't' }],
          },
          'not-an-object': 'x',
          'bad-types': { digest: 1, watching: 'yes' },
        }),
      ),
    ).toEqual({
      good: {
        digest: 'sha256:a',
        resources: [{ kind: 'Agent', name: 'kyc' }],
        watching: true,
      },
      'bad-resources': { digest: 'sha256:b' },
      'bad-items': { resources: [{ kind: 'Team', name: 't' }] },
      'bad-types': {},
    });
  });

  it('follows what another tab writes', () => {
    const store = createStore();
    const unsubscribe = store.sub(marketplaceInstallMemoAtom, () => undefined);
    const next = { 'ns/r': { digest: 'sha256:a', watching: true } };
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: MARKETPLACE_INSTALL_MEMO_KEY,
        newValue: JSON.stringify(next),
      }),
    );
    expect(store.get(marketplaceInstallMemoAtom)).toEqual(next);
    unsubscribe();
  });
});
