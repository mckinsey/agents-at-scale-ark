'use client';

import type {
  InstallMemo,
  InstallResourceRef,
} from '@/atoms/marketplace-install';
import { ArrowForward } from '@/components/icons';
import { InstallNotice } from '@/components/marketplace/install-notice';
import { installStages } from '@/components/marketplace/install-stage-list';
import { Button } from '@/components/ui/button';
import { IconShell } from '@/components/ui/icon-shell';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  getInstallResourceHref,
  getInstallResourceLinkLabel,
} from '@/lib/constants/install-resource-routes';
import { useNamespacedNavigation } from '@/lib/hooks/use-namespaced-navigation';
import type { MarketplaceInstallRecord } from '@/lib/services/marketplace-installs';
import { useMarketplaceInstall } from '@/lib/services/marketplace-installs-hooks';

export const UNTRUSTED_OUTPUT_NOTE =
  'Output reported by the cluster. Anyone with access to this namespace can write it.';

export function rememberedResources(
  memo: InstallMemo | undefined,
  record: MarketplaceInstallRecord,
): InstallResourceRef[] | undefined {
  if (!memo?.digest || memo.digest !== record.digest) {
    return undefined;
  }
  return memo.resources;
}

export function failureMessage(record: MarketplaceInstallRecord): string {
  if (record.state === 'timed-out') {
    return 'The install did not finish in time and was stopped. Contact the platform team.';
  }
  const failed = installStages(record).find(stage => stage.state === 'failed');
  return failed
    ? `The install failed while ${failed.label.toLowerCase()}. Contact the platform team.`
    : 'The install failed. Contact the platform team.';
}

function installedLine(record: MarketplaceInstallRecord): string | undefined {
  const by = record.installedBy ? ` by ${record.installedBy}` : '';
  const when = record.startedAt
    ? ` on ${new Date(record.startedAt).toLocaleString()}`
    : '';
  return by || when ? `Installed${by}${when}.` : undefined;
}

function ResourceLinks({
  resources,
  onNavigate,
}: Readonly<{ resources: InstallResourceRef[]; onNavigate?: () => void }>) {
  const { push } = useNamespacedNavigation();

  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead size="small">Kind</TableHead>
          <TableHead size="small">Name</TableHead>
          <TableHead size="small" className="text-right">
            Result
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {resources.map(resource => {
          const href = getInstallResourceHref(resource.kind, resource.name);
          return (
            <TableRow key={`${resource.kind}/${resource.name}`}>
              <TableCell size="small" className="text-fg-secondary h-11">
                {resource.kind}
              </TableCell>
              <TableCell size="small" className="h-11">
                {resource.name}
              </TableCell>
              <TableCell size="small" className="h-11 text-right">
                {href ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      push(href);
                      onNavigate?.();
                    }}>
                    {getInstallResourceLinkLabel(resource.kind)}
                    <IconShell size="sm">
                      <ArrowForward />
                    </IconShell>
                  </Button>
                ) : (
                  <span className="text-fg-tertiary">Created</span>
                )}
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

function FailureDetails({
  record,
}: Readonly<{ record: MarketplaceInstallRecord }>) {
  const target =
    record.itemName && record.source
      ? { name: record.itemName, source: record.source }
      : undefined;
  const details = useMarketplaceInstall(target);
  const warnings = (details.data?.events ?? []).filter(
    event => event.type === 'Warning',
  );
  const log = details.data?.log;

  if (warnings.length === 0 && !log) {
    return null;
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="paragraph-small-primary text-fg-secondary">
        {UNTRUSTED_OUTPUT_NOTE}
      </p>
      {warnings.length > 0 && (
        <ul className="paragraph-small-primary text-fg-primary flex flex-col gap-1">
          {warnings.map((event, index) => (
            <li
              key={`${index}/${event.objectKind}/${event.objectName}/${event.reason}`}>
              {event.objectKind} {event.objectName}: {event.reason}.{' '}
              {event.message}
            </li>
          ))}
        </ul>
      )}
      {log && (
        <pre className="bg-surface-bg-tertiary paragraph-code-text text-fg-primary max-h-60 overflow-auto px-3 py-2 break-all whitespace-pre-wrap">
          {log}
        </pre>
      )}
    </div>
  );
}

export function InstallResult({
  record,
  resources,
  onNavigate,
}: Readonly<{
  record: MarketplaceInstallRecord;
  resources?: InstallResourceRef[];
  onNavigate?: () => void;
}>) {
  if (record.state === 'failed' || record.state === 'timed-out') {
    return (
      <div className="flex flex-col gap-6">
        <InstallNotice tone="error" message={failureMessage(record)} />
        <FailureDetails record={record} />
      </div>
    );
  }

  const line = installedLine(record);
  return (
    <div className="flex flex-col gap-6">
      {line && (
        <p className="paragraph-small-primary text-fg-secondary">{line}</p>
      )}
      {resources && resources.length > 0 && (
        <ResourceLinks resources={resources} onNavigate={onNavigate} />
      )}
    </div>
  );
}
