import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import HomePage from '@/app/(dashboard)/page';
import { APIError } from '@/lib/api/client';
import { useGetAllWorkflowTemplates } from '@/lib/services/workflow-templates-hooks';

vi.mock('@/providers/NamespaceProvider', () => ({
  useNamespace: () => ({
    namespace: 'test-namespace',
    isNamespaceResolved: true,
    isPending: false,
    readOnlyMode: false,
  }),
}));

vi.mock('@/components/alerts', () => ({
  NoDefaultModelAlert: () => null,
}));

vi.mock('@/components/namespaced-link', () => ({
  NamespacedLink: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock('@/components/cards', () => ({
  HomepageModelsCard: () => <div data-testid="card" />,
  HomepageAgentsCard: () => <div data-testid="card" />,
  HomepageTeamsCard: () => <div data-testid="card" />,
  HomepageWorkflowTemplatesCard: () => <div data-testid="card" />,
  HomepageMcpServersCard: () => <div data-testid="card" />,
  HomepageMemoryCard: () => <div data-testid="card" />,
}));

vi.mock('@/lib/services/workflow-templates-hooks', () => ({
  useGetAllWorkflowTemplates: vi.fn(),
}));

type WorkflowTemplatesQuery = ReturnType<typeof useGetAllWorkflowTemplates>;

function mockWorkflowTemplatesError(error: unknown) {
  vi.mocked(useGetAllWorkflowTemplates).mockReturnValue({
    data: undefined,
    isPending: false,
    error,
  } as unknown as WorkflowTemplatesQuery);
}

function cardGrid() {
  return screen.getAllByTestId('card')[0].parentElement;
}

describe('HomePage card grid', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('uses six columns when Argo Workflows is installed', () => {
    mockWorkflowTemplatesError(null);

    render(<HomePage />);

    expect(cardGrid()).toHaveClass('xl:grid-cols-6');
    expect(cardGrid()).not.toHaveClass('xl:grid-cols-5');
  });

  it('uses five columns when Argo Workflows is not installed', () => {
    mockWorkflowTemplatesError(
      new APIError(
        "Resource type 'workflowtemplates' is not available in the cluster (CRD not installed)",
        404,
      ),
    );

    render(<HomePage />);

    expect(cardGrid()).toHaveClass('xl:grid-cols-5');
    expect(cardGrid()).not.toHaveClass('xl:grid-cols-6');
  });

  it('keeps six columns for other workflow template errors', () => {
    mockWorkflowTemplatesError(new APIError('Internal server error', 500));

    render(<HomePage />);

    expect(cardGrid()).toHaveClass('xl:grid-cols-6');
  });
});
