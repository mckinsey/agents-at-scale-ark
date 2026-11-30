'use client';

import { useEffect } from 'react';

import { InstallNotice } from '@/components/marketplace/install-notice';
import { InstallResourceTable } from '@/components/marketplace/install-resource-table';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Skeleton } from '@/components/ui/skeleton';
import type { MarketplaceItem } from '@/lib/api/generated/marketplace-types';
import { installReleaseOf } from '@/lib/services/marketplace-install-state';
import {
  type MarketplaceInstallPreview,
  installErrorOf,
} from '@/lib/services/marketplace-installs';
import {
  useMarketplaceInstallRecords,
  usePreviewMarketplaceInstall,
} from '@/lib/services/marketplace-installs-hooks';

const DIGEST_SHOWN_LENGTH = 19;

interface MarketplaceInstallDialogProps {
  readonly item: MarketplaceItem;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onShowCommand?: (reason: string) => void;
}

function shortDigest(digest: string): string {
  return digest.length > DIGEST_SHOWN_LENGTH
    ? `${digest.slice(0, DIGEST_SHOWN_LENGTH)}…`
    : digest;
}

function PreviewSummary({
  preview,
}: Readonly<{ preview: MarketplaceInstallPreview }>) {
  const rows: [string, string, string][] = [
    ['Source', preview.source, preview.source],
    ['Chart', preview.chartName, preview.chartRef],
    ['Version', preview.chartVersion, preview.chartVersion],
    ['Digest', shortDigest(preview.digest), preview.digest],
    ['Release', preview.releaseName, preview.releaseName],
    ['Namespace', preview.namespace, preview.namespace],
  ];

  return (
    <dl className="border-stroke-divider grid grid-cols-2 gap-x-6 gap-y-3 border-b px-3 pb-5 sm:grid-cols-3">
      {rows.map(([label, value, full]) => (
        <div key={label} className="flex min-w-0 flex-col gap-1">
          <dt className="label-small-primary text-fg-secondary">{label}</dt>
          <dd
            className="paragraph-small-primary text-fg-primary truncate"
            title={full}>
            {value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function PreviewSkeleton() {
  return (
    <div className="flex flex-col gap-4">
      <output className="sr-only">Loading installation preview</output>
      <Skeleton className="h-14 w-full" />
      {Array.from({ length: 4 }, (_, index) => (
        <Skeleton key={index} className="h-8 w-full" />
      ))}
    </div>
  );
}

function unverifiableMessage(count: number, blocked: boolean): string {
  const subject =
    count === 1
      ? '1 resource could not be checked'
      : `${count} resources could not be checked`;
  const pronoun = count === 1 ? 'it' : 'them';
  return blocked
    ? `${subject} because you cannot read ${pronoun} in this namespace, so the install cannot start. Contact the platform team.`
    : `${subject} because you cannot read ${pronoun}, so conflicts cannot be ruled out.`;
}

function blockedMessage(count: number): string {
  if (count === 0) {
    return 'This install cannot proceed. Contact the platform team.';
  }
  return count === 1
    ? '1 resource cannot be installed as it is. Remove the conflict or contact the platform team.'
    : `${count} resources cannot be installed as they are. Remove the conflicts or contact the platform team.`;
}

export function MarketplaceInstallDialog({
  item,
  open,
  onOpenChange,
  onShowCommand,
}: MarketplaceInstallDialogProps) {
  const catalog = item.catalog;
  const name = catalog?.name;
  const source = catalog?.source;
  const preview = usePreviewMarketplaceInstall();
  const records = useMarketplaceInstallRecords();
  const { mutate, reset } = preview;

  useEffect(() => {
    if (!open || !name || !source) {
      return;
    }
    mutate({ name, source });
    return () => reset();
  }, [open, name, source, mutate, reset]);

  const release = catalog ? installReleaseOf(catalog) : undefined;
  const otherInstall = records?.find(
    record => record.state === 'installing' && record.release !== release,
  );
  const failure = preview.error ? installErrorOf(preview.error) : undefined;
  const existing =
    failure?.code === 'already-installed' ? failure.record : undefined;
  const data = preview.data;
  const conflictCount = data
    ? data.resources.filter(
        resource =>
          resource.state !== 'free' && resource.state !== 'unverifiable',
      ).length
    : 0;
  const unverifiableCount = data
    ? data.resources.filter(resource => resource.state === 'unverifiable')
        .length
    : 0;
  const previewFailed = Boolean(failure) && !existing;
  const showCommand =
    previewFailed && failure && onShowCommand
      ? () =>
          onShowCommand(
            `The dashboard could not prepare this install: ${failure.message}`,
          )
      : undefined;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Install {item.name}</DialogTitle>
          <DialogDescription>
            {previewFailed && 'The install could not be prepared.'}
            {!previewFailed &&
              (data?.blocked
                ? 'This install cannot proceed as it is.'
                : 'These resources will be created in your namespace.')}
          </DialogDescription>
        </DialogHeader>

        <ScrollArea className="max-h-[22rem] pr-4">
          <div className="flex flex-col gap-6">
            {preview.isPending && <PreviewSkeleton />}
            {existing && (
              <InstallNotice
                tone="warning"
                message={`This item already has an install in this namespace (${existing.state}).`}
              />
            )}
            {failure && !existing && (
              <InstallNotice
                tone="error"
                message={`Could not prepare the install: ${failure.message}`}
              />
            )}
            {data && (
              <>
                <PreviewSummary preview={data} />
                {data.blocked &&
                  (conflictCount > 0 || unverifiableCount === 0) && (
                    <InstallNotice
                      tone="error"
                      message={blockedMessage(conflictCount)}
                    />
                  )}
                {!data.blocked && otherInstall && (
                  <InstallNotice
                    tone="warning"
                    message={`Installing ${otherInstall.itemName ?? otherInstall.release}. One install runs at a time in a namespace, so this can start once that finishes.`}
                  />
                )}
                {unverifiableCount > 0 && (
                  <InstallNotice
                    tone={data.blocked ? 'error' : 'warning'}
                    message={unverifiableMessage(
                      unverifiableCount,
                      data.blocked,
                    )}
                  />
                )}
                <InstallResourceTable resources={data.resources} />
              </>
            )}
          </div>
        </ScrollArea>

        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          {showCommand && (
            <Button variant="outline" onClick={showCommand}>
              Show the install command
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
