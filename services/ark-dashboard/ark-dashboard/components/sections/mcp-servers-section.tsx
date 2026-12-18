'use client';

import { PlugConnect } from '@/components/icons';
import { McpServersTable } from '@/components/sections/mcp-servers-table';
import {
  ResourceListCreateButton,
  ResourceListSection,
} from '@/components/sections/resource-list-section';
import { DOCS_URLS } from '@/lib/constants/docs';
import {
  useDeleteMcpServer,
  usePagedMcpServers,
} from '@/lib/services/mcp-servers-hooks';

export function McpServersSection() {
  const {
    items: servers,
    isPending,
    error,
    refetch,
    dataUpdatedAt,
    pagination,
  } = usePagedMcpServers();
  const deleteMcpServer = useDeleteMcpServer();

  return (
    <ResourceListSection
      icon={<PlugConnect />}
      title="MCP servers"
      showCount
      subtitle="Add and manage all your MCPs"
      createAction={
        <ResourceListCreateButton href="/mcp/new" label="Add MCP" />
      }
      learnMoreUrl={DOCS_URLS.tools}
      entityLabel="MCP Server"
      entityPluralLabel="MCP servers"
      emptyTitle="No MCP Servers Yet"
      emptyDescription={
        <>
          <p className="mb-2">You haven&apos;t added any MCP Servers yet.</p>
          <p>Get started by adding your first MCP Server.</p>
        </>
      }
      items={servers}
      loading={isPending}
      error={error}
      dataUpdatedAt={dataUpdatedAt}
      onDelete={id => deleteMcpServer.mutate(id)}
      onReload={() => refetch()}
      pagination={pagination}
      renderTable={(items, onDelete, reload) => (
        <McpServersTable
          servers={items}
          onDelete={onDelete}
          onAuthChanged={reload}
        />
      )}
    />
  );
}
