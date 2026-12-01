'use client';

import { useAtom, useAtomValue } from 'jotai';
import { useState } from 'react';

import { isMarketplaceInstallEnabledAtom } from '@/atoms/experimental-features';
import {
  installMemoKey,
  marketplaceInstallMemoAtom,
} from '@/atoms/marketplace-install';
import { Autorenew, CheckCircle, ErrorIcon } from '@/components/icons';
import { rememberedResources } from '@/components/marketplace/install-result';
import { InstallResultDialog } from '@/components/marketplace/install-result-dialog';
import {
  InstallStageList,
  installStages,
} from '@/components/marketplace/install-stage-list';
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover';
import { SidebarMenuButton, SidebarMenuItem } from '@/components/ui/sidebar';
import { installDisplayName } from '@/lib/services/marketplace-install-state';
import type {
  MarketplaceInstallRecord,
  MarketplaceInstallRecordState,
} from '@/lib/services/marketplace-installs';
import { useMarketplaceInstallRecords } from '@/lib/services/marketplace-installs-hooks';
import { useNamespace } from '@/providers/NamespaceProvider';

const FINISHED_LABEL: Readonly<
  Partial<Record<MarketplaceInstallRecordState, string>>
> = {
  installed: 'installed',
  'platform-managed': 'installed',
  failed: 'failed to install',
  'timed-out': 'timed out',
};

const FINISHED_STATES: readonly MarketplaceInstallRecordState[] = [
  'installed',
  'platform-managed',
  'failed',
  'timed-out',
];

function NoticeIcon({
  state,
}: Readonly<{ state: MarketplaceInstallRecordState }>) {
  if (state === 'installing') {
    return (
      <Autorenew className="h-4 w-4 animate-spin motion-reduce:animate-none" />
    );
  }
  if (state === 'installed' || state === 'platform-managed') {
    return <CheckCircle className="text-status-success h-4 w-4" />;
  }
  return <ErrorIcon className="text-status-error h-4 w-4" />;
}

function RunningInstall({
  record,
}: Readonly<{ record: MarketplaceInstallRecord }>) {
  const label = `Installing ${installDisplayName(record)}`;
  const stages = installStages(record);
  const current = stages.find(stage => stage.state === 'running');

  return (
    <SidebarMenuItem>
      <Popover>
        <PopoverTrigger asChild>
          <SidebarMenuButton
            aria-label={`${label}. Show progress.`}
            tooltip={label}>
            <NoticeIcon state={record.state} />
            <span className="truncate">{label}</span>
          </SidebarMenuButton>
        </PopoverTrigger>
        <PopoverContent side="right" align="end" className="w-[22rem]">
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1">
              <p className="label-regular-primary text-fg-primary">{label}</p>
              <p className="paragraph-small-primary text-fg-secondary">
                {current ? `${current.label}. ` : ''}This continues if you
                navigate away.
              </p>
            </div>
            <InstallStageList stages={stages} />
          </div>
        </PopoverContent>
      </Popover>
    </SidebarMenuItem>
  );
}

function FinishedInstall({
  record,
  memoKey,
}: Readonly<{ record: MarketplaceInstallRecord; memoKey: string }>) {
  const [memos, setMemos] = useAtom(marketplaceInstallMemoAtom);
  const [open, setOpen] = useState(false);
  const label = `${installDisplayName(record)} ${FINISHED_LABEL[record.state] ?? ''}`;

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) {
      setMemos(current => ({
        ...current,
        [memoKey]: { ...current[memoKey], watching: false },
      }));
    }
  };

  return (
    <>
      <SidebarMenuItem>
        <SidebarMenuButton
          aria-label={`${label}. Show result.`}
          tooltip={label}
          onClick={() => setOpen(true)}>
          <NoticeIcon state={record.state} />
          <span className="truncate">{label}</span>
        </SidebarMenuButton>
      </SidebarMenuItem>
      <InstallResultDialog
        name={installDisplayName(record)}
        record={record}
        resources={rememberedResources(memos[memoKey], record)}
        open={open}
        onOpenChange={handleOpenChange}
      />
    </>
  );
}

function InstallIndicator() {
  const { namespace } = useNamespace();
  const records = useMarketplaceInstallRecords();
  const memos = useAtomValue(marketplaceInstallMemoAtom);

  const running = records?.find(record => record.state === 'installing');
  if (running) {
    return <RunningInstall record={running} />;
  }

  const finished = records?.find(
    record =>
      FINISHED_STATES.includes(record.state) &&
      memos[installMemoKey(namespace, record.release)]?.watching,
  );
  if (finished) {
    return (
      <FinishedInstall
        record={finished}
        memoKey={installMemoKey(namespace, finished.release)}
      />
    );
  }
  return null;
}

export function MarketplaceInstallIndicator() {
  const enabled = useAtomValue(isMarketplaceInstallEnabledAtom);
  return enabled ? <InstallIndicator /> : null;
}
