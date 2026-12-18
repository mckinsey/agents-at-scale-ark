'use client';

import { Group } from '@/components/icons';
import {
  ResourceListCreateButton,
  ResourceListSection,
} from '@/components/sections/resource-list-section';
import { TeamsTable } from '@/components/sections/teams-table';
import { DOCS_URLS } from '@/lib/constants/docs';
import { useDeleteTeam, usePagedTeams } from '@/lib/services/teams-hooks';

export function TeamsSection() {
  const {
    items: teams,
    isPending,
    error,
    refetch,
    dataUpdatedAt,
    pagination,
  } = usePagedTeams();
  const deleteTeam = useDeleteTeam();

  return (
    <ResourceListSection
      icon={<Group />}
      title="Teams"
      subtitle="Create and manage teams of agents"
      createAction={
        <ResourceListCreateButton href="/teams/new" label="Create team" />
      }
      learnMoreUrl={DOCS_URLS.teams}
      entityLabel="Team"
      entityPluralLabel="teams"
      emptyTitle="No teams yet"
      emptyDescription={
        <>
          <p className="mb-2">You haven&apos;t created any teams yet.</p>
          <p>Get started by creating your first team.</p>
        </>
      }
      items={teams}
      loading={isPending}
      error={error}
      dataUpdatedAt={dataUpdatedAt}
      onDelete={id => deleteTeam.mutate(id)}
      onReload={() => refetch()}
      pagination={pagination}
      renderTable={(items, onDelete) => (
        <TeamsTable teams={items} onDelete={onDelete} />
      )}
    />
  );
}
