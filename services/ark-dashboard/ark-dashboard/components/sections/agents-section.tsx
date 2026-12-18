'use client';

import { AgentsApiAccess } from '@/components/dialogs/agents-api-access';
import { SmartToy } from '@/components/icons';
import { AgentsTable } from '@/components/sections/agents-table';
import {
  ResourceListCreateButton,
  ResourceListSection,
} from '@/components/sections/resource-list-section';
import { DOCS_URLS } from '@/lib/constants/docs';
import { useDeleteAgent, usePagedAgents } from '@/lib/services/agents-hooks';
import { getAgentOriginLabel } from '@/lib/utils/origin-icon';

export function AgentsSection() {
  const {
    items: agents,
    isPending,
    error,
    refetch,
    dataUpdatedAt,
    pagination,
  } = usePagedAgents();
  const deleteAgent = useDeleteAgent();

  return (
    <ResourceListSection
      icon={<SmartToy />}
      title="Agents"
      subtitle="Create and manage agents to automate tasks"
      createAction={
        <ResourceListCreateButton href="/agents/new" label="Create agent" />
      }
      learnMoreUrl={DOCS_URLS.agents}
      entityLabel="Agent"
      entityPluralLabel="agents"
      emptyTitle="No agents yet"
      emptyDescription={
        <>
          <p className="mb-2">You haven&apos;t created any agents yet.</p>
          <p>Get started by creating your first agent.</p>
        </>
      }
      headerActions={<AgentsApiAccess />}
      originFilter={{
        label: 'Origin',
        getValue: agent => getAgentOriginLabel(agent.annotations),
      }}
      items={agents}
      loading={isPending}
      error={error}
      dataUpdatedAt={dataUpdatedAt}
      onDelete={id => deleteAgent.mutate(id)}
      onReload={() => refetch()}
      pagination={pagination}
      renderTable={(items, onDelete) => (
        <AgentsTable agents={items} onDelete={onDelete} />
      )}
    />
  );
}
