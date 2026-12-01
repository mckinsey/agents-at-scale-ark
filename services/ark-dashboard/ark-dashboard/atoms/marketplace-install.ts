import { atomWithStorage } from 'jotai/utils';

export const MARKETPLACE_INSTALL_MEMO_KEY = 'marketplace-install-memo';

export interface InstallResourceRef {
  kind: string;
  name: string;
}

export interface InstallMemo {
  digest?: string | null;
  resources?: InstallResourceRef[];
  watching?: boolean;
}

export type InstallMemos = Record<string, InstallMemo>;

export function installMemoKey(namespace: string, release: string): string {
  return `${namespace}/${release}`;
}

function isMemos(value: unknown): value is InstallMemos {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const memoStorage = {
  getItem(key: string, initialValue: InstallMemos): InstallMemos {
    try {
      const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? 'null');
      return isMemos(parsed) ? parsed : initialValue;
    } catch {
      return initialValue;
    }
  },
  setItem(key: string, value: InstallMemos): void {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      return;
    }
  },
  removeItem(key: string): void {
    try {
      localStorage.removeItem(key);
    } catch {
      return;
    }
  },
};

export const marketplaceInstallMemoAtom = atomWithStorage<InstallMemos>(
  MARKETPLACE_INSTALL_MEMO_KEY,
  {},
  memoStorage,
  { getOnInit: true },
);
