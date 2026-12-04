import { z } from 'zod';

import type { MarketplaceItemCatalog } from '@/lib/api/generated/marketplace-types';

const ARK_CLI_MARKETPLACE_URLS = new Set([
  'https://raw.githubusercontent.com/mckinsey/agents-at-scale-marketplace/main/marketplace.json',
  'https://github.com/mckinsey/agents-at-scale-marketplace/raw/main/marketplace.json',
]);

const ARK_CLI_CATEGORY_PATHS: Readonly<Record<string, string>> = {
  service: 'services',
  agent: 'agents',
  executor: 'executors',
};

const helmReleaseNameSchema = z
  .string()
  .min(1, 'Helm release name is required')
  .max(53, 'Helm release name must be 53 characters or less')
  .regex(
    /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/,
    'Helm release name must consist of lowercase letters, numbers, hyphens, and dots, ' +
      'and must start and end with an alphanumeric character',
  );

const helmNamespaceSchema = z
  .string()
  .min(1, 'Namespace is required')
  .max(63, 'Namespace must be 63 characters or less')
  .regex(
    /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/,
    'Namespace must consist of lowercase letters, numbers, and hyphens, ' +
      'and must start and end with an alphanumeric character (RFC 1123)',
  );

export const MISSING_INSTALL_CONFIGURATION =
  'Item does not have installation configuration';

const BUILD_FAILED = 'Failed to install marketplace item';

const SHELL_SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/;

export function shellQuote(arg: string): string {
  return SHELL_SAFE.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;
}

export interface MarketplaceInstallCommand {
  name: string;
  helmCommand: string;
  arkCommand?: string;
}

export type MarketplaceInstallCommandResult =
  | { command: MarketplaceInstallCommand; error?: undefined }
  | { command?: undefined; error: string };

function buildArkCommand(
  id: string,
  catalog: MarketplaceItemCatalog,
): string | undefined {
  if (
    !catalog.sourceUrl ||
    !ARK_CLI_MARKETPLACE_URLS.has(catalog.sourceUrl) ||
    !catalog.type
  )
    return undefined;
  const categoryPath = ARK_CLI_CATEGORY_PATHS[catalog.type];
  return categoryPath
    ? `ark install marketplace/${categoryPath}/${id}`
    : undefined;
}

function validationError(
  releaseName: string,
  namespace?: string,
): string | undefined {
  const release = helmReleaseNameSchema.safeParse(releaseName);
  if (!release.success) {
    return `Validation failed: ${release.error.issues[0].message}`;
  }
  if (namespace) {
    const ns = helmNamespaceSchema.safeParse(namespace);
    if (!ns.success) {
      return `Validation failed: ${ns.error.issues[0].message}`;
    }
  }
  return undefined;
}

export function buildInstallCommand(
  id: string,
  catalog: MarketplaceItemCatalog,
): MarketplaceInstallCommandResult {
  const { chartPath, helmReleaseName, namespace, installArgs } = catalog;
  if (!chartPath || !helmReleaseName) {
    return { error: MISSING_INSTALL_CONFIGURATION };
  }

  const error = validationError(helmReleaseName, namespace);
  if (error) {
    return { error };
  }

  const helmArgs = ['upgrade', '--install', helmReleaseName, chartPath];
  if (namespace) {
    helmArgs.push('--namespace', namespace);
  }
  if (installArgs) {
    try {
      helmArgs.push(...installArgs);
    } catch {
      return { error: BUILD_FAILED };
    }
  }

  return {
    command: {
      name: catalog.name || id,
      helmCommand: `helm ${helmArgs.map(arg => shellQuote(String(arg))).join(' ')}`,
      arkCommand: buildArkCommand(id, catalog),
    },
  };
}
