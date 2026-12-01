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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toResource(value: unknown): InstallResourceRef | undefined {
  if (
    isRecord(value) &&
    typeof value.kind === 'string' &&
    typeof value.name === 'string'
  ) {
    return { kind: value.kind, name: value.name };
  }
  return undefined;
}

function toMemo(value: unknown): InstallMemo | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const memo: InstallMemo = {};
  if (typeof value.digest === 'string' || value.digest === null) {
    memo.digest = value.digest;
  }
  if (Array.isArray(value.resources)) {
    memo.resources = value.resources
      .map(toResource)
      .filter((resource): resource is InstallResourceRef => Boolean(resource));
  }
  if (typeof value.watching === 'boolean') {
    memo.watching = value.watching;
  }
  return memo;
}

export function parseMemos(raw: string | null): InstallMemos | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw ?? 'null');
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) {
    return undefined;
  }
  const memos: InstallMemos = {};
  for (const [key, value] of Object.entries(parsed)) {
    const memo = toMemo(value);
    if (memo) {
      memos[key] = memo;
    }
  }
  return memos;
}

const memoStorage = {
  getItem(key: string, initialValue: InstallMemos): InstallMemos {
    try {
      return parseMemos(localStorage.getItem(key)) ?? initialValue;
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
  subscribe(
    key: string,
    callback: (value: InstallMemos) => void,
    initialValue: InstallMemos,
  ): () => void {
    if (typeof window === 'undefined') {
      return () => undefined;
    }
    const onStorage = (event: StorageEvent) => {
      if (event.key === key) {
        callback(parseMemos(event.newValue) ?? initialValue);
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  },
};

export const marketplaceInstallMemoAtom = atomWithStorage<InstallMemos>(
  MARKETPLACE_INSTALL_MEMO_KEY,
  {},
  memoStorage,
  { getOnInit: true },
);
