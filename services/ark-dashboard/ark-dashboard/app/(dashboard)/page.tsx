'use client';

import { NoDefaultModelAlert } from '@/components/alerts';
import {
  HomepageAgentsCard,
  HomepageMcpServersCard,
  HomepageMemoryCard,
  HomepageModelsCard,
  HomepageTeamsCard,
  HomepageWorkflowTemplatesCard,
} from '@/components/cards';
import { ResourcePageHeader } from '@/components/common/resource-page-header';
import { Dashboard } from '@/components/icons';
import { NamespacedLink } from '@/components/namespaced-link';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { isArgoNotInstalledError } from '@/lib/services/workflow-templates';
import { useGetAllWorkflowTemplates } from '@/lib/services/workflow-templates-hooks';
import { useNamespace } from '@/providers/NamespaceProvider';

export default function HomePage() {
  const { readOnlyMode } = useNamespace();
  const { error: workflowTemplatesError } = useGetAllWorkflowTemplates();
  const cardColumns = isArgoNotInstalledError(workflowTemplatesError)
    ? 'xl:grid-cols-5'
    : 'xl:grid-cols-6';

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ScrollArea className="min-h-0 flex-1">
        <div className="content-shell flex w-full flex-col gap-5">
          <ResourcePageHeader
            icon={<Dashboard />}
            title="Home"
            description="Monitor and manage your AI infrastructure from one central location"
            actions={
              readOnlyMode ? (
                <Button disabled>Create agent</Button>
              ) : (
                <NamespacedLink href="/agents/new">
                  <Button>Create agent</Button>
                </NamespacedLink>
              )
            }
          />

          <NoDefaultModelAlert />

          <div
            className={`grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3 ${cardColumns}`}>
            <HomepageModelsCard />
            <HomepageAgentsCard />
            <HomepageTeamsCard />
            <HomepageWorkflowTemplatesCard />
            <HomepageMcpServersCard />
            <HomepageMemoryCard />
          </div>
        </div>
      </ScrollArea>
    </div>
  );
}
