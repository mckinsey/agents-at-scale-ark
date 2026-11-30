'use client';

import { Warning } from '@/components/icons';
import { Badge } from '@/components/ui/badge';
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
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import type {
  MarketplaceInstallResource,
  MarketplaceInstallResourceState,
} from '@/lib/services/marketplace-installs';

export const RESOURCE_STATE_LABEL: Readonly<
  Record<MarketplaceInstallResourceState, string>
> = {
  free: 'New',
  'conflict-release': 'Owned by another release',
  'conflict-unmanaged': 'Already exists',
  'cluster-scoped': 'Cluster-scoped',
  'namespace-mismatch': 'Other namespace',
  crd: 'Custom resource definition',
  'skip-webhook-label': 'Skips validation',
  'rbac-escalation': 'Permission escalation',
  'reserved-secret': 'Reserved secret',
  'personal-secret-ref': 'Uses a personal secret',
  'psa-violation': 'Breaks pod security',
  unverifiable: 'Cannot verify',
};

function resourceDetail(resource: MarketplaceInstallResource): string {
  if (resource.message) {
    return resource.message;
  }
  if (resource.state === 'conflict-release' && resource.ownedByRelease) {
    return `Owned by release ${resource.ownedByRelease}`;
  }
  return RESOURCE_STATE_LABEL[resource.state];
}

function ResourceStatus({
  resource,
}: Readonly<{ resource: MarketplaceInstallResource }>) {
  const label = RESOURCE_STATE_LABEL[resource.state] ?? resource.state;

  if (resource.state === 'free') {
    return <span className="text-fg-tertiary">{label}</span>;
  }

  const tone =
    resource.state === 'unverifiable'
      ? 'text-status-warning'
      : 'text-status-error';

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span
          tabIndex={0}
          className={`${tone} inline-flex cursor-default items-center justify-end gap-1.5`}>
          <IconShell size="sm">
            <Warning />
          </IconShell>
          {label}
        </span>
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-[320px] text-pretty">
        {resourceDetail(resource)}
      </TooltipContent>
    </Tooltip>
  );
}

export function InstallResourceTable({
  resources,
}: Readonly<{ resources: MarketplaceInstallResource[] }>) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead size="small">Kind</TableHead>
          <TableHead size="small">Name</TableHead>
          <TableHead size="small" className="text-right">
            Status
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {resources.map(resource => (
          <TableRow
            key={`${resource.apiVersion}/${resource.kind}/${resource.namespace ?? ''}/${resource.name}`}>
            <TableCell size="small" className="text-fg-secondary h-11">
              <span className="inline-flex items-center gap-2">
                {resource.kind}
                {resource.hook && (
                  <Badge format="pill" size="sm" variant="alternative">
                    Hook
                  </Badge>
                )}
              </span>
            </TableCell>
            <TableCell size="small" className="h-11">
              {resource.name}
            </TableCell>
            <TableCell size="small" className="h-11 text-right">
              <ResourceStatus resource={resource} />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
