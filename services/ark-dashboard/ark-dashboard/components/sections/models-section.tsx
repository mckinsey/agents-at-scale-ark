'use client';

import { Memory } from '@/components/icons';
import { ModelsTable } from '@/components/sections/models-table';
import {
  ResourceListCreateButton,
  ResourceListSection,
} from '@/components/sections/resource-list-section';
import { DOCS_URLS } from '@/lib/constants/docs';
import { useDeleteModel, usePagedModels } from '@/lib/services/models-hooks';

export function ModelsSection() {
  const {
    items: models,
    isPending,
    error,
    refetch,
    dataUpdatedAt,
    pagination,
  } = usePagedModels();
  const deleteModel = useDeleteModel();

  return (
    <ResourceListSection
      icon={<Memory />}
      title="Models"
      subtitle="Add and manage all your models"
      createAction={
        <ResourceListCreateButton href="/models/new" label="Add model" />
      }
      learnMoreUrl={DOCS_URLS.models}
      entityLabel="Model"
      entityPluralLabel="models"
      emptyTitle="No models yet"
      emptyDescription={
        <>
          <p className="mb-2">You haven&apos;t added any models yet.</p>
          <p>Get started by adding your first model.</p>
        </>
      }
      items={models}
      loading={isPending}
      error={error}
      dataUpdatedAt={dataUpdatedAt}
      onDelete={id => deleteModel.mutate(id)}
      onReload={() => refetch()}
      pagination={pagination}
      renderTable={(items, onDelete) => (
        <ModelsTable models={items} onDelete={onDelete} />
      )}
    />
  );
}
