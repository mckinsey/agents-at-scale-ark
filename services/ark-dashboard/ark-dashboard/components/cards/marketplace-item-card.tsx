'use client';

import { useAtomValue } from 'jotai';
import type { ComponentType, SVGProps } from 'react';
import { useState } from 'react';
import { toast } from 'sonner';

import { isMarketplaceInstallEnabledAtom } from '@/atoms/experimental-features';
import {
  type MarketplaceCommand,
  MarketplaceCommandDialog,
} from '@/components/cards/marketplace-command-dialog';
import {
  AutoReadPlay,
  Check,
  Dns,
  OpenInNew,
  SaveAlt,
  SmartToy,
} from '@/components/icons';
import { MarketplaceInstallDialog } from '@/components/marketplace/marketplace-install-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { IconShell } from '@/components/ui/icon-shell';
import { StatusIndicator } from '@/components/ui/status-indicator';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import type { MarketplaceItem } from '@/lib/api/generated/marketplace-types';
import {
  CAPABILITY_REASON_MESSAGES,
  CAPABILITY_UNKNOWN_MESSAGE,
  NOT_INSTALLABLE_MESSAGE,
} from '@/lib/constants/marketplace-install-reasons';
import {
  MISSING_INSTALL_CONFIGURATION,
  buildInstallCommand,
} from '@/lib/services/marketplace-commands';
import {
  findInstallRecord,
  isInstalledState,
  resolveInstallState,
} from '@/lib/services/marketplace-install-state';
import type {
  MarketplaceInstallCapability,
  MarketplaceInstallRecordState,
} from '@/lib/services/marketplace-installs';
import {
  useMarketplaceInstallCapability,
  useMarketplaceInstallRecords,
} from '@/lib/services/marketplace-installs-hooks';
import { cn } from '@/lib/utils';
import { isSafeExternalUrl, openExternalUrl } from '@/lib/utils/external-url';
import { useNamespace } from '@/providers/NamespaceProvider';

const VISIBLE_TAGS = 3;

interface MarketplaceItemCardProps {
  item: MarketplaceItem;
  className?: string;
}

interface TypeBadge {
  readonly label: string;
  readonly icon?: ComponentType<SVGProps<SVGSVGElement>>;
}

interface InstallStatusConfig {
  readonly label: string;
  readonly dotClass: string;
  readonly tooltip: string;
  readonly opensDialog: boolean;
}

const INSTALL_STATUS: Readonly<
  Partial<Record<MarketplaceInstallRecordState, InstallStatusConfig>>
> = {
  installing: {
    label: 'Installing…',
    dotClass: 'bg-status-information',
    tooltip: 'This install is running. It continues if you navigate away.',
    opensDialog: true,
  },
  failed: {
    label: 'Failed to install',
    dotClass: 'bg-status-error',
    tooltip: 'The install failed. Contact the platform team.',
    opensDialog: true,
  },
  'timed-out': {
    label: 'Timed out',
    dotClass: 'bg-status-error',
    tooltip: 'The install did not finish in time. Contact the platform team.',
    opensDialog: true,
  },
  'platform-managed': {
    label: 'Platform managed',
    dotClass: 'bg-fg-tertiary',
    tooltip:
      'The platform team manages this release. Contact them to change it.',
    opensDialog: false,
  },
};

function InstallStatus({
  config,
  onOpen,
}: Readonly<{ config: InstallStatusConfig; onOpen: () => void }>) {
  const indicator = (
    <StatusIndicator label={config.label} dotClass={config.dotClass} />
  );
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {config.opensDialog ? (
          <Button variant="ghost" size="sm" onClick={onOpen}>
            {indicator}
          </Button>
        ) : (
          <span tabIndex={0} className="cursor-default">
            {indicator}
          </span>
        )}
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-[320px] text-pretty">
        {config.tooltip}
      </TooltipContent>
    </Tooltip>
  );
}

interface CapabilityState {
  readonly data?: MarketplaceInstallCapability;
  readonly isError: boolean;
}

function fallbackReason(
  item: MarketplaceItem,
  capability: CapabilityState,
): string | undefined {
  if (capability.isError) {
    return CAPABILITY_UNKNOWN_MESSAGE;
  }
  if (!capability.data) {
    return undefined;
  }
  if (!capability.data.enabled) {
    return capability.data.reason
      ? CAPABILITY_REASON_MESSAGES[capability.data.reason]
      : CAPABILITY_UNKNOWN_MESSAGE;
  }
  return item.catalog?.installable ? undefined : NOT_INSTALLABLE_MESSAGE;
}

function typeBadge(item: MarketplaceItem): TypeBadge {
  if (item.category === 'agents') {
    return { label: 'Agent', icon: SmartToy };
  }
  const label = item.type.charAt(0).toUpperCase() + item.type.slice(1);
  if (item.type === 'service') {
    return { label, icon: Dns };
  }
  if (item.type === 'demo') {
    return { label, icon: AutoReadPlay };
  }
  return { label };
}

export function MarketplaceItemCard({
  item,
  className,
}: MarketplaceItemCardProps) {
  const [showCommandDialog, setShowCommandDialog] = useState(false);
  const [showInstallDialog, setShowInstallDialog] = useState(false);
  const { namespace } = useNamespace();
  const [installCommand, setInstallCommand] = useState<MarketplaceCommand>({});
  const [previewFailure, setPreviewFailure] = useState<string>();
  const installFlagEnabled = useAtomValue(isMarketplaceInstallEnabledAtom);
  const capability = useMarketplaceInstallCapability();
  const commandReason = installFlagEnabled
    ? fallbackReason(item, capability)
    : undefined;
  const canInstall =
    installFlagEnabled &&
    capability.data?.enabled === true &&
    item.catalog?.installable === true;
  const checkingCapability = installFlagEnabled && capability.isLoading;
  const installRecords = useMarketplaceInstallRecords();
  const installState = installRecords
    ? resolveInstallState(item, installRecords)
    : undefined;
  const ownRecord = findInstallRecord(item, installRecords);
  const otherInstall = installRecords?.find(
    record => record.state === 'installing' && record !== ownRecord,
  );
  const installStatus =
    canInstall && installState ? INSTALL_STATUS[installState] : undefined;

  const handleInstall = () => {
    const result = item.catalog
      ? buildInstallCommand(item.id, item.catalog)
      : { error: MISSING_INSTALL_CONFIGURATION };
    if (result.error !== undefined) {
      toast.error(`Failed to install ${item.name}`, {
        description: result.error,
        duration: 8000,
      });
      return;
    }
    setInstallCommand(result.command);
    setShowCommandDialog(true);
  };

  const isInstalled = installState
    ? isInstalledState(installState)
    : item.status === 'installed';
  const safeUis = (item.uis ?? []).filter(ui => isSafeExternalUrl(ui.url));
  const { label: typeLabel, icon: TypeIcon } = typeBadge(item);
  const hiddenTagCount = item.tags.length - VISIBLE_TAGS;

  return (
    <TooltipProvider>
      <Card
        className={cn(
          'bg-surface-secondary flex h-full flex-col justify-between gap-4 border-0 p-5',
          className,
        )}>
        <div className="flex flex-col gap-6">
          <div className="flex items-center justify-between">
            <Badge
              format="pill"
              size="sm"
              variant="alternative"
              withIcon={Boolean(TypeIcon)}>
              {TypeIcon && (
                <IconShell size="sm" variant="secondary">
                  <TypeIcon />
                </IconShell>
              )}
              {typeLabel}
            </Badge>
          </div>

          <div className="flex flex-col gap-1">
            <p className="text-fg-primary headings-h3-regular">{item.name}</p>
            <div className="flex flex-col gap-2">
              <p className="text-fg-primary paragraph-regular-primary line-clamp-2 min-h-10">
                {item.shortDescription}
              </p>
              {item.source && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <p className="text-fg-secondary paragraph-small-primary cursor-default truncate">
                      Source: {item.source}
                    </p>
                  </TooltipTrigger>
                  <TooltipContent side="top" className="max-w-md">
                    <p className="break-all">{item.source}</p>
                  </TooltipContent>
                </Tooltip>
              )}
            </div>
          </div>
        </div>

        {item.tags.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {item.tags.slice(0, VISIBLE_TAGS).map(tag => (
              <Badge key={tag} format="pill" size="sm" variant="alternative">
                {tag}
              </Badge>
            ))}
            {hiddenTagCount > 0 && (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Badge
                    format="pill"
                    size="sm"
                    variant="alternative"
                    tabIndex={0}
                    aria-label={`${hiddenTagCount} more tags`}
                    className="cursor-default">
                    +{hiddenTagCount}
                  </Badge>
                </TooltipTrigger>
                <TooltipContent side="top" className="max-w-xs">
                  <p>{item.tags.slice(VISIBLE_TAGS).join(', ')}</p>
                </TooltipContent>
              </Tooltip>
            )}
          </div>
        )}

        <div className="flex flex-col gap-3">
          {isInstalled && safeUis.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {safeUis.map(ui => (
                <Button
                  key={ui.url}
                  variant="secondary"
                  size="sm"
                  onClick={() => openExternalUrl(ui.url)}>
                  {ui.label}
                  <IconShell size="sm" variant="secondary">
                    <OpenInNew />
                  </IconShell>
                </Button>
              ))}
            </div>
          )}

          <div className="flex w-full items-center justify-between pl-1">
            <p className="text-fg-secondary paragraph-small-primary">
              v{item.version}
            </p>

            {item.type === 'demo' ? (
              <Button
                variant="outline"
                size="sm"
                onClick={() => openExternalUrl(item.repository)}
                disabled={!isSafeExternalUrl(item.repository)}>
                View
                <IconShell size="sm" variant="secondary">
                  <OpenInNew />
                </IconShell>
              </Button>
            ) : installStatus ? (
              <InstallStatus
                config={installStatus}
                onOpen={() => setShowInstallDialog(true)}
              />
            ) : canInstall && !isInstalled ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <span
                    tabIndex={otherInstall ? 0 : -1}
                    className="inline-flex">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={Boolean(otherInstall)}
                      onClick={() => setShowInstallDialog(true)}>
                      <IconShell size="sm" variant="secondary">
                        <SaveAlt />
                      </IconShell>
                      Install
                    </Button>
                  </span>
                </TooltipTrigger>
                {otherInstall && (
                  <TooltipContent
                    side="top"
                    className="max-w-[320px] text-pretty">
                    {`Installing ${otherInstall.itemName ?? otherInstall.release}. One install runs at a time in a namespace.`}
                  </TooltipContent>
                )}
              </Tooltip>
            ) : (
              <Button
                variant="outline"
                size="sm"
                onClick={handleInstall}
                disabled={isInstalled || checkingCapability}>
                {isInstalled ? (
                  <>
                    Installed
                    <IconShell size="sm" variant="secondary">
                      <Check />
                    </IconShell>
                  </>
                ) : (
                  'Get'
                )}
              </Button>
            )}
          </div>
        </div>

        {canInstall && (
          <MarketplaceInstallDialog
            key={namespace}
            item={item}
            open={showInstallDialog}
            onOpenChange={setShowInstallDialog}
            onShowCommand={reason => {
              setShowInstallDialog(false);
              setPreviewFailure(reason);
              handleInstall();
            }}
          />
        )}

        <MarketplaceCommandDialog
          open={showCommandDialog}
          onOpenChange={next => {
            setShowCommandDialog(next);
            if (!next) {
              setPreviewFailure(undefined);
            }
          }}
          command={installCommand}
          itemName={item.name}
          action="install"
          reason={previewFailure ?? commandReason}
        />
      </Card>
    </TooltipProvider>
  );
}
