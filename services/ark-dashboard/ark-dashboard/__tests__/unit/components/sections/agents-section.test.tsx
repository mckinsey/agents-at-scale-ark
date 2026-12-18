import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { resetAppRouterMock } from '@/__tests__/setup/mock-app-router';
import { AgentsSection } from '@/components/sections/agents-section';
import { toast } from '@/components/ui/sonner';
import type { AgentListItem } from '@/lib/services';

const mockUsePagedAgents = vi.fn();
const mockMutate = vi.fn();
const mockRefetch = vi.fn();
const mockReadOnly = { value: false };

vi.mock('next/navigation', async () => {
  const { createAppRouterMock } =
    await import('@/__tests__/setup/mock-app-router');
  return createAppRouterMock();
});

beforeEach(() => {
  resetAppRouterMock();
});

vi.mock('@/lib/services/agents-hooks', () => ({
  usePagedAgents: () => mockUsePagedAgents(),
  useDeleteAgent: () => ({ mutate: mockMutate }),
}));

vi.mock('@/providers/NamespaceProvider', () => ({
  useNamespace: () => ({
    namespace: 'default',
    readOnlyMode: mockReadOnly.value,
  }),
}));

vi.mock('@/lib/hooks', () => ({
  useDelayedLoading: (loading: boolean) => loading,
}));

vi.mock('@/components/sections/agents-table', () => ({
  AgentsTable: ({ agents }: { agents: AgentListItem[] }) => (
    <div data-testid="agents-table">
      {agents.map(a => (
        <div key={a.id}>{a.name}</div>
      ))}
    </div>
  ),
}));

vi.mock('@/components/namespaced-link', () => ({
  NamespacedLink: ({
    href,
    children,
  }: {
    href: string;
    children: React.ReactNode;
  }) => <a href={href}>{children}</a>,
}));

vi.mock('@/components/ui/sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
}));

const sampleAgents: AgentListItem[] = [
  {
    id: '1',
    name: 'alpha',
    description: 'first',
    available: 'True',
  } as AgentListItem,
  {
    id: '2',
    name: 'beta',
    description: 'second',
    available: 'False',
  } as AgentListItem,
];

const mockLoadMore = vi.fn();

const mockQueryResult = (
  overrides: Partial<{
    data: AgentListItem[];
    isPending: boolean;
    error: unknown;
    hasNextPage: boolean;
    isFetchingNextPage: boolean;
    totalCount: number | null;
  }> = {},
) => ({
  items: overrides.data ?? [],
  isPending: overrides.isPending ?? false,
  error: overrides.error ?? null,
  dataUpdatedAt: 0,
  refetch: mockRefetch,
  pagination: {
    hasNextPage: overrides.hasNextPage ?? false,
    isFetchingNextPage: overrides.isFetchingNextPage ?? false,
    totalCount:
      overrides.totalCount === undefined
        ? (overrides.data?.length ?? 0)
        : overrides.totalCount,
    onLoadMore: mockLoadMore,
  },
});

describe('AgentsSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockReadOnly.value = false;
    mockUsePagedAgents.mockReturnValue(mockQueryResult());
  });

  it('shows Loading... while data is pending', () => {
    mockUsePagedAgents.mockReturnValue(mockQueryResult({ isPending: true }));
    render(<AgentsSection />);
    expect(screen.getByText('Loading...')).toBeInTheDocument();
  });

  it('shows the empty state when there are no agents', async () => {
    mockUsePagedAgents.mockReturnValue(mockQueryResult({ data: [] }));
    render(<AgentsSection />);
    expect(await screen.findByText('No agents yet')).toBeInTheDocument();
    const learnMore = screen.getByRole('link', { name: /learn more/i });
    expect(learnMore).toHaveAttribute(
      'href',
      'https://mckinsey.github.io/agents-at-scale-ark/user-guide/agents/',
    );
  });

  it('renders AgentsTable with returned agents', async () => {
    mockUsePagedAgents.mockReturnValue(mockQueryResult({ data: sampleAgents }));
    render(<AgentsSection />);
    expect(await screen.findByTestId('agents-table')).toBeInTheDocument();
    expect(screen.getByText('alpha')).toBeInTheDocument();
    expect(screen.getByText('beta')).toBeInTheDocument();
  });

  it('filters by search term (case-insensitive)', async () => {
    mockUsePagedAgents.mockReturnValue(mockQueryResult({ data: sampleAgents }));
    render(<AgentsSection />);
    await screen.findByTestId('agents-table');
    await userEvent.type(screen.getByPlaceholderText('Search'), 'ALP');
    expect(screen.getByText('alpha')).toBeInTheDocument();
    expect(screen.queryByText('beta')).not.toBeInTheDocument();
  });

  it('disables Create Agent button in readOnly mode', async () => {
    mockReadOnly.value = true;
    mockUsePagedAgents.mockReturnValue(mockQueryResult({ data: sampleAgents }));
    render(<AgentsSection />);
    await screen.findByTestId('agents-table');
    expect(screen.getByRole('button', { name: 'Create agent' })).toBeDisabled();
  });

  it('renders Create Agent link when not readOnly', async () => {
    mockUsePagedAgents.mockReturnValue(mockQueryResult({ data: sampleAgents }));
    render(<AgentsSection />);
    await screen.findByTestId('agents-table');
    const link = screen.getByRole('link', { name: /create agent/i });
    expect(link).toHaveAttribute('href', '/agents/new');
  });

  it('surfaces a load error via toast instead of a silent empty state', async () => {
    mockUsePagedAgents.mockReturnValue(
      mockQueryResult({ data: [], error: new Error('boom') }),
    );
    render(<AgentsSection />);
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('Failed to Load agents', {
        description: 'boom',
      });
    });
  });

  it('hides the load-more footer when there is a single page', async () => {
    mockUsePagedAgents.mockReturnValue(mockQueryResult({ data: sampleAgents }));
    render(<AgentsSection />);
    await screen.findByTestId('agents-table');
    expect(
      screen.queryByTestId('resource-list-pagination'),
    ).not.toBeInTheDocument();
  });

  it('shows a load-more footer with the server total when more pages exist', async () => {
    mockUsePagedAgents.mockReturnValue(
      mockQueryResult({
        data: sampleAgents,
        hasNextPage: true,
        totalCount: 250,
      }),
    );
    render(<AgentsSection />);
    await screen.findByTestId('agents-table');
    expect(screen.getByText('Showing 2 of 250 agents')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(mockLoadMore).toHaveBeenCalledTimes(1);
  });

  it('falls back to a lower bound when the server gives no total', async () => {
    mockUsePagedAgents.mockReturnValue(
      mockQueryResult({
        data: sampleAgents,
        hasNextPage: true,
        totalCount: null,
      }),
    );
    render(<AgentsSection />);
    await screen.findByTestId('agents-table');
    expect(screen.getByText('Showing 2 of 2+ agents')).toBeInTheDocument();
  });

  it('disables load more while the next page is in flight', async () => {
    mockUsePagedAgents.mockReturnValue(
      mockQueryResult({
        data: sampleAgents,
        hasNextPage: true,
        isFetchingNextPage: true,
      }),
    );
    render(<AgentsSection />);
    await screen.findByTestId('agents-table');
    expect(screen.getByRole('button', { name: 'Loading...' })).toBeDisabled();
  });

  it('offers load more when no loaded agent matches the search', async () => {
    mockUsePagedAgents.mockReturnValue(
      mockQueryResult({
        data: sampleAgents,
        hasNextPage: true,
        totalCount: 250,
      }),
    );
    render(<AgentsSection />);
    await screen.findByTestId('agents-table');
    await userEvent.type(screen.getByPlaceholderText('Search'), 'zzz');
    expect(
      screen.getByText(
        'No loaded agents match your filters. Load more to search further.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Load more' })).toBeEnabled();
  });
});
