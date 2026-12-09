'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useAtomValue } from 'jotai';

import { isMarketplaceInstallEnabledAtom } from '@/atoms/experimental-features';
import {
  createRetryQueryHandler,
  retryQueryHandler,
} from '@/lib/utils/query-retry';
import { useNamespace } from '@/providers/NamespaceProvider';

import {
  type MarketplaceInstallRecord,
  installErrorOf,
  marketplaceInstallsService,
} from './marketplace-installs';

export const MARKETPLACE_INSTALL_CAPABILITY_QUERY_KEY =
  'marketplace-install-capability';
export const MARKETPLACE_INSTALLS_QUERY_KEY = 'marketplace-installs';
export const MARKETPLACE_INSTALL_QUERY_KEY = 'marketplace-install';
export const MARKETPLACE_INSTALL_POLL_INTERVAL_MS = 3000;

const CAPABILITY_LOST_CODES: readonly string[] = [
  'namespace-not-enabled',
  'policy-missing',
];

export interface MarketplaceInstallTarget {
  name: string;
  source: string;
}

export interface MarketplaceInstallStart extends MarketplaceInstallTarget {
  digest: string;
}

export interface MarketplaceInstallsOptions {
  refetchOnEntry?: boolean;
  poll?: boolean;
}

const retryCapabilityOnce = createRetryQueryHandler(1);

export function installPollInterval(
  records: MarketplaceInstallRecord[] | undefined,
): number | false {
  return records?.some(record => record.state === 'installing')
    ? MARKETPLACE_INSTALL_POLL_INTERVAL_MS
    : false;
}

export function useMarketplaceInstallCapability() {
  const { namespace } = useNamespace();
  const flagEnabled = useAtomValue(isMarketplaceInstallEnabledAtom);
  return useQuery({
    queryKey: [MARKETPLACE_INSTALL_CAPABILITY_QUERY_KEY, namespace],
    queryFn: () => marketplaceInstallsService.getCapability(namespace),
    enabled: flagEnabled && Boolean(namespace),
    retry: retryCapabilityOnce,
  });
}

export function useMarketplaceInstalls({
  refetchOnEntry = false,
  poll = false,
}: MarketplaceInstallsOptions = {}) {
  const { namespace } = useNamespace();
  const flagEnabled = useAtomValue(isMarketplaceInstallEnabledAtom);
  const capability = useMarketplaceInstallCapability();
  const queryClient = useQueryClient();
  return useQuery({
    queryKey: [MARKETPLACE_INSTALLS_QUERY_KEY, namespace],
    queryFn: async () => {
      try {
        return await marketplaceInstallsService.list(namespace);
      } catch (error) {
        const code = installErrorOf(error).code;
        if (code && CAPABILITY_LOST_CODES.includes(code)) {
          queryClient.invalidateQueries({
            queryKey: [MARKETPLACE_INSTALL_CAPABILITY_QUERY_KEY],
          });
        }
        throw error;
      }
    },
    enabled:
      flagEnabled && Boolean(namespace) && capability.data?.enabled === true,
    refetchOnMount: refetchOnEntry ? 'always' : false,
    refetchInterval: query =>
      poll
        ? MARKETPLACE_INSTALL_POLL_INTERVAL_MS
        : installPollInterval(query.state.data),
    retry: retryQueryHandler,
  });
}

export function useMarketplaceInstallRecords(
  options: MarketplaceInstallsOptions = {},
): MarketplaceInstallRecord[] | undefined {
  const flagEnabled = useAtomValue(isMarketplaceInstallEnabledAtom);
  const capability = useMarketplaceInstallCapability();
  const installs = useMarketplaceInstalls(options);
  if (!flagEnabled || capability.data?.enabled !== true) {
    return undefined;
  }
  return installs.data;
}

export function useMarketplaceInstall(
  target: MarketplaceInstallTarget | undefined,
) {
  const { namespace } = useNamespace();
  return useQuery({
    queryKey: [
      MARKETPLACE_INSTALL_QUERY_KEY,
      target?.name,
      target?.source,
      namespace,
    ],
    queryFn: () => {
      if (!target) {
        throw new Error('No marketplace install selected');
      }
      return marketplaceInstallsService.get(
        namespace,
        target.name,
        target.source,
      );
    },
    enabled: Boolean(target) && Boolean(namespace),
    retry: retryQueryHandler,
  });
}

export function usePreviewMarketplaceInstall() {
  const { namespace } = useNamespace();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ name, source }: MarketplaceInstallTarget) =>
      marketplaceInstallsService.preview(namespace, name, source),
    onError: error => {
      if (installErrorOf(error).code === 'already-installed') {
        queryClient.invalidateQueries({
          queryKey: [MARKETPLACE_INSTALLS_QUERY_KEY],
        });
      }
    },
  });
}

export function useStartMarketplaceInstall() {
  const { namespace } = useNamespace();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ name, source, digest }: MarketplaceInstallStart) =>
      marketplaceInstallsService.start(namespace, name, source, digest),
    onSettled: () => {
      queryClient.invalidateQueries({
        queryKey: [MARKETPLACE_INSTALLS_QUERY_KEY],
      });
    },
  });
}
