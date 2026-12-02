'use client';

import type { InstallResourceRef } from '@/atoms/marketplace-install';
import { InstallResult } from '@/components/marketplace/install-result';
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
import { ScrollArea } from '@/components/ui/scroll-area';
import type { MarketplaceInstallRecord } from '@/lib/services/marketplace-installs';

interface InstallResultDialogProps {
  readonly name: string;
  readonly record: MarketplaceInstallRecord;
  readonly resources?: InstallResourceRef[];
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}

export function InstallResultDialog({
  name,
  record,
  resources,
  open,
  onOpenChange,
}: InstallResultDialogProps) {
  const failed = record.state === 'failed' || record.state === 'timed-out';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {failed ? `Install ${name}` : `${name} installed`}
          </DialogTitle>
          <DialogDescription>
            {failed ? 'The install did not complete.' : 'The install finished.'}
          </DialogDescription>
        </DialogHeader>

        <ScrollArea className="max-h-[22rem] pr-4">
          <div className="flex flex-col gap-6">
            {failed && <InstallStageList stages={installStages(record)} />}
            <InstallResult
              record={record}
              resources={resources}
              onNavigate={() => onOpenChange(false)}
            />
          </div>
        </ScrollArea>

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
