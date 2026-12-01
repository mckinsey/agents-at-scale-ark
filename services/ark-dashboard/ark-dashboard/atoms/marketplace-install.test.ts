import { createStore } from 'jotai';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  MARKETPLACE_INSTALL_MEMO_KEY,
  marketplaceInstallMemoAtom,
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
});
