'use client';

import { Cancel, CheckCircle } from '@/components/icons';
import { StatusBadge } from '@/components/ui/badge';
import { IconShell } from '@/components/ui/icon-shell';
import { Spinner } from '@/components/ui/spinner';
import type {
  MarketplaceInstallRecord,
  MarketplaceInstallStage,
} from '@/lib/services/marketplace-installs';

export type InstallStageState = 'pending' | 'running' | 'done' | 'failed';

export interface InstallStageRow {
  id: MarketplaceInstallStage;
  label: string;
  state: InstallStageState;
}

const STAGES: readonly { id: MarketplaceInstallStage; label: string }[] = [
  { id: 'resolve', label: 'Resolving chart' },
  { id: 'apply', label: 'Creating resources' },
  { id: 'ready', label: 'Waiting for resources to become ready' },
];

function markStages(
  current: MarketplaceInstallStage,
  currentState: InstallStageState,
): InstallStageRow[] {
  const index = STAGES.findIndex(stage => stage.id === current);
  return STAGES.map((stage, position) => {
    let state: InstallStageState = 'pending';
    if (position < index) {
      state = 'done';
    } else if (position === index) {
      state = currentState;
    }
    return { ...stage, state };
  });
}

export function installStages(
  record: Pick<MarketplaceInstallRecord, 'state' | 'stage' | 'failedStage'>,
): InstallStageRow[] {
  if (record.state === 'installing') {
    return markStages(record.stage ?? 'resolve', 'running');
  }
  if (record.state === 'failed' || record.state === 'timed-out') {
    return markStages(record.failedStage ?? 'resolve', 'failed');
  }
  if (record.state === 'installed') {
    return STAGES.map(stage => ({ ...stage, state: 'done' }));
  }
  return STAGES.map(stage => ({ ...stage, state: 'pending' }));
}

function StageIcon({ state }: Readonly<{ state: InstallStageState }>) {
  if (state === 'running') {
    return <Spinner size="sm" className="text-fg-primary" />;
  }

  if (state === 'done') {
    return (
      <IconShell size="sm" className="text-status-success">
        <CheckCircle />
      </IconShell>
    );
  }

  if (state === 'failed') {
    return (
      <IconShell size="sm" className="text-status-error">
        <Cancel />
      </IconShell>
    );
  }

  return <StatusBadge variant="neutral" size="sm" />;
}

export function InstallStageList({
  stages,
}: Readonly<{ stages: InstallStageRow[] }>) {
  return (
    <ol className="flex flex-col gap-4">
      {stages.map(stage => (
        <li
          key={stage.id}
          data-state={stage.state}
          className="flex items-center gap-3">
          <span className="flex size-4 items-center justify-center">
            <StageIcon state={stage.state} />
          </span>
          <span
            className={
              stage.state === 'pending'
                ? 'paragraph-regular-primary text-fg-tertiary'
                : 'paragraph-regular-primary text-fg-primary'
            }>
            {stage.label}
          </span>
        </li>
      ))}
    </ol>
  );
}
