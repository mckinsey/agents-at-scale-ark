'use client';

import { useAtomValue, useSetAtom } from 'jotai';
import { useEffect, useRef } from 'react';

import { isMarketplaceInstallEnabledAtom } from '@/atoms/experimental-features';
import {
  type InstallMemos,
  installMemoKey,
  marketplaceInstallMemoAtom,
} from '@/atoms/marketplace-install';
import { Button } from '@/components/ui/button';
import { toast } from '@/components/ui/sonner';
import { useNamespacedNavigation } from '@/lib/hooks/use-namespaced-navigation';
import { installDisplayName } from '@/lib/services/marketplace-install-state';
import type { MarketplaceInstallRecord } from '@/lib/services/marketplace-installs';
import { useMarketplaceInstallRecords } from '@/lib/services/marketplace-installs-hooks';
import { useNamespace } from '@/providers/NamespaceProvider';

export function updateMemos(
  current: InstallMemos,
  namespace: string,
  records: MarketplaceInstallRecord[],
): InstallMemos {
  const prefix = `${namespace}/`;
  const present = new Set(
    records.map(record => installMemoKey(namespace, record.release)),
  );
  let changed = false;
  const next: InstallMemos = {};

  for (const [key, memo] of Object.entries(current)) {
    if (key.startsWith(prefix) && !present.has(key) && !memo.watching) {
      changed = true;
      continue;
    }
    next[key] = memo;
  }

  for (const record of records) {
    if (record.state !== 'installing') {
      continue;
    }
    const key = installMemoKey(namespace, record.release);
    const memo = next[key];
    if (memo?.watching && memo.digest === record.digest) {
      continue;
    }
    next[key] =
      memo && memo.digest === record.digest
        ? { ...memo, watching: true }
        : { digest: record.digest, watching: true };
    changed = true;
  }

  return changed ? next : current;
}

function useInstallOutcomes() {
  const { namespace } = useNamespace();
  const records = useMarketplaceInstallRecords();
  const setMemos = useSetAtom(marketplaceInstallMemoAtom);
  const { push } = useNamespacedNavigation();
  const previous = useRef(new Map<string, MarketplaceInstallRecord['state']>());

  useEffect(() => {
    if (!records) {
      return;
    }
    const before = previous.current;
    const now = new Map<string, MarketplaceInstallRecord['state']>();

    for (const record of records) {
      const key = installMemoKey(namespace, record.release);
      now.set(key, record.state);
      if (record.state === 'installing') {
        continue;
      }
      if (before.get(key) !== 'installing') {
        continue;
      }
      if (record.state === 'installed') {
        toast.success(`${installDisplayName(record)} installed`, {
          action: (
            <Button
              variant="outline"
              size="sm"
              onClick={() => push('/marketplace')}>
              View
            </Button>
          ),
        });
      } else if (record.state === 'timed-out') {
        toast.error(
          `${installDisplayName(record)} timed out before finishing. Contact the platform team.`,
          { duration: 8000 },
        );
      } else if (record.state === 'failed') {
        toast.error(
          `${installDisplayName(record)} failed to install. Contact the platform team.`,
          { duration: 8000 },
        );
      }
    }
    previous.current = now;

    setMemos(current => updateMemos(current, namespace, records));
  }, [records, namespace, push, setMemos]);
}

function InstallWatcher() {
  useInstallOutcomes();
  return null;
}

export function MarketplaceInstallWatcher() {
  const enabled = useAtomValue(isMarketplaceInstallEnabledAtom);
  return enabled ? <InstallWatcher /> : null;
}
