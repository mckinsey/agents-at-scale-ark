'use client';

import { useAtomValue, useSetAtom } from 'jotai';
import { useEffect, useRef, useState } from 'react';

import {
  installMemoKey,
  marketplaceInstallMemoAtom,
} from '@/atoms/marketplace-install';
import { SaveAlt } from '@/components/icons';
import { InstallNotice } from '@/components/marketplace/install-notice';
import { InstallResourceTable } from '@/components/marketplace/install-resource-table';
import {
  InstallResult,
  rememberedResources,
} from '@/components/marketplace/install-result';
import {
  InstallStageList,
  installStages,
} from '@/components/marketplace/install-stage-list';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { IconShell } from '@/components/ui/icon-shell';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Skeleton } from '@/components/ui/skeleton';
import type { MarketplaceItem } from '@/lib/api/generated/marketplace-types';
import {
  findInstallRecord,
  installReleaseOf,
} from '@/lib/services/marketplace-install-state';
import {
  type MarketplaceInstallPreview,
  type MarketplaceInstallRecord,
  installErrorOf,
} from '@/lib/services/marketplace-installs';
import {
  MARKETPLACE_INSTALL_POLL_INTERVAL_MS,
  useMarketplaceInstallRecords,
  useMarketplaceInstalls,
  usePreviewMarketplaceInstall,
  useStartMarketplaceInstall,
} from '@/lib/services/marketplace-installs-hooks';
import { useNamespace } from '@/providers/NamespaceProvider';

const DIGEST_SHOWN_LENGTH = 19;

type InstallPhase = 'preview' | 'installing' | 'done' | 'failed';

interface DialogNotice {
  readonly tone: 'error' | 'warning';
  readonly message: string;
}

const PREVIEW_AGAIN_MESSAGES: Readonly<Record<string, string>> = {
  'preview-expired': 'The preview expired. Review it again before installing.',
  'conflicts-changed':
    'Something in the namespace changed since the preview. Review it again before installing.',
};

function withoutFinalPeriod(text: string): string {
  return text.endsWith('.') ? text.slice(0, -1) : text;
}

function startMayHaveRun(code: string | undefined, status?: number): boolean {
  if (code === 'busy') {
    return true;
  }
  return code === undefined && (status === undefined || status >= 500);
}

const BUSY_MESSAGE =
  'The install is taking a while to start. Its progress will show here.';

const RETRY_MESSAGE =
  'The install has not started yet, ark-api may still be cleaning up an earlier one. Try again in a moment.';

const BUSY_POLLS_BEFORE_RETRY = 2;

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

function phaseOf(record: MarketplaceInstallRecord | undefined): InstallPhase {
  switch (record?.state) {
    case 'installing':
      return 'installing';
    case 'installed':
    case 'platform-managed':
      return 'done';
    case 'failed':
    case 'timed-out':
      return 'failed';
    default:
      return 'preview';
  }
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
  const start = useStartMarketplaceInstall();
  const [notice, setNotice] = useState<DialogNotice | null>(null);
  const [waitingForServer, setWaitingForServer] = useState(false);
  const [expectingRecord, setExpectingRecord] = useState(false);
  const [busySince, setBusySince] = useState<number>();
  const records = useMarketplaceInstallRecords({
    poll: open && expectingRecord,
  });
  const installs = useMarketplaceInstalls();
  const { mutate, reset } = preview;
  const { namespace } = useNamespace();
  const memos = useAtomValue(marketplaceInstallMemoAtom);
  const setMemos = useSetAtom(marketplaceInstallMemoAtom);
  const memoKey = catalog
    ? installMemoKey(namespace, installReleaseOf(catalog))
    : undefined;

  const serverRecord = findInstallRecord(item, records);
  const serverRecordActive =
    serverRecord !== undefined && serverRecord.state !== 'installable';
  const record = serverRecordActive ? serverRecord : start.data;
  const phase = phaseOf(record);

  useEffect(() => {
    if (serverRecordActive) {
      setExpectingRecord(false);
      setWaitingForServer(false);
      setBusySince(undefined);
    }
  }, [serverRecordActive]);

  useEffect(() => {
    if (!waitingForServer || busySince === undefined || serverRecordActive) {
      return;
    }
    const waited =
      installs.dataUpdatedAt -
      busySince -
      BUSY_POLLS_BEFORE_RETRY * MARKETPLACE_INSTALL_POLL_INTERVAL_MS;
    if (waited >= 0) {
      setWaitingForServer(false);
      setExpectingRecord(false);
      setBusySince(undefined);
      setNotice({ tone: 'warning', message: RETRY_MESSAGE });
    }
  }, [waitingForServer, busySince, serverRecordActive, installs.dataUpdatedAt]);

  const recordsKnown = records !== undefined || installs.isError;
  useEffect(() => {
    if (!open || !name || !source || !recordsKnown || phase !== 'preview') {
      return;
    }
    mutate({ name, source });
    return () => reset();
  }, [open, name, source, recordsKnown, phase, mutate, reset]);

  const showsResult = open && (phase === 'done' || phase === 'failed');
  useEffect(() => {
    if (!showsResult || !memoKey) {
      return;
    }
    setMemos(current =>
      current[memoKey]?.watching
        ? { ...current, [memoKey]: { ...current[memoKey], watching: false } }
        : current,
    );
  }, [showsResult, memoKey, setMemos]);

  const resetStart = start.reset;
  useEffect(() => {
    if (!open) {
      setNotice(null);
      setWaitingForServer(false);
      setExpectingRecord(false);
      setBusySince(undefined);
      resetStart();
    }
  }, [open, resetStart]);

  const otherInstall = records?.find(
    entry => entry.state === 'installing' && entry !== serverRecord,
  );
  const installStateKey = `${serverRecord?.state ?? ''}|${otherInstall?.release ?? ''}`;
  const previousStateKey = useRef(installStateKey);
  useEffect(() => {
    if (previousStateKey.current !== installStateKey) {
      setNotice(null);
    }
    previousStateKey.current = installStateKey;
  }, [installStateKey]);

  const listFailure = installs.isError
    ? installErrorOf(installs.error)
    : undefined;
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
  const canStart =
    Boolean(data) &&
    !data?.blocked &&
    !otherInstall &&
    !start.isPending &&
    !waitingForServer;

  const handleInstall = () => {
    if (!data || !name || !source) {
      return;
    }
    const rememberStart = () => {
      if (!memoKey) {
        return;
      }
      const resources = data.resources.map(resource => ({
        kind: resource.kind,
        name: resource.name,
      }));
      setMemos(current => ({
        ...current,
        [memoKey]: { digest: data.digest, resources, watching: true },
      }));
    };
    setNotice(null);
    start.mutate(
      { name, source, digest: data.digest },
      {
        onSuccess: () => {
          setExpectingRecord(true);
          rememberStart();
        },
        onError: error => {
          const startFailure = installErrorOf(error);
          const code = startFailure.code ?? '';
          if (Object.hasOwn(PREVIEW_AGAIN_MESSAGES, code)) {
            setNotice({
              tone: 'warning',
              message: PREVIEW_AGAIN_MESSAGES[code],
            });
            mutate({ name, source });
          } else if (startMayHaveRun(startFailure.code, startFailure.status)) {
            setWaitingForServer(true);
            setExpectingRecord(true);
            setBusySince(Date.now());
            rememberStart();
            setNotice({ tone: 'warning', message: BUSY_MESSAGE });
          } else if (code === 'another-install-active') {
            setNotice({ tone: 'warning', message: startFailure.message });
          } else if (code !== 'already-installed') {
            setNotice({
              tone: 'error',
              message: `The install did not start: ${withoutFinalPeriod(startFailure.message)}. Contact the platform team.`,
            });
          }
        },
      },
    );
  };

  let description = 'These resources will be created in your namespace.';
  if (phase === 'installing') {
    description = 'Installing. You can close this, it keeps running.';
  } else if (phase === 'done') {
    description = 'The install finished.';
  } else if (phase === 'failed') {
    description = 'The install did not complete.';
  } else if (previewFailed) {
    description = 'The install could not be prepared.';
  } else if (data?.blocked) {
    description = 'This install cannot proceed as it is.';
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {phase === 'done'
              ? `${item.name} installed`
              : `Install ${item.name}`}
          </DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>

        <ScrollArea className="max-h-[22rem] pr-4">
          <div className="flex flex-col gap-6">
            {listFailure && (
              <InstallNotice
                tone="warning"
                message={`Could not read the install state of this namespace: ${listFailure.message}`}
              />
            )}
            {notice && (
              <InstallNotice tone={notice.tone} message={notice.message} />
            )}

            {record && (phase === 'installing' || phase === 'failed') && (
              <InstallStageList stages={installStages(record)} />
            )}
            {record && (phase === 'done' || phase === 'failed') && (
              <InstallResult
                record={record}
                resources={rememberedResources(
                  memoKey ? memos[memoKey] : undefined,
                  record,
                )}
                onNavigate={() => onOpenChange(false)}
              />
            )}

            {phase === 'preview' && (
              <>
                {(preview.isPending || !recordsKnown) && <PreviewSkeleton />}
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
              </>
            )}
          </div>
        </ScrollArea>

        <DialogFooter>
          {phase === 'preview' ? (
            <>
              <Button variant="ghost" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              {showCommand && (
                <Button variant="outline" onClick={showCommand}>
                  Show the install command
                </Button>
              )}
              <Button onClick={handleInstall} disabled={!canStart}>
                <IconShell size="sm">
                  <SaveAlt />
                </IconShell>
                Install
              </Button>
            </>
          ) : (
            <Button variant="outline" onClick={() => onOpenChange(false)}>
              Close
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
