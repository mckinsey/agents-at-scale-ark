import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import {
  InstallResourceTable,
  RESOURCE_STATE_LABEL,
} from '@/components/marketplace/install-resource-table';
import { TooltipProvider } from '@/components/ui/tooltip';
import type {
  MarketplaceInstallResource,
  MarketplaceInstallResourceState,
} from '@/lib/services/marketplace-installs';

const STATES: MarketplaceInstallResourceState[] = [
  'free',
  'conflict-release',
  'conflict-unmanaged',
  'cluster-scoped',
  'namespace-mismatch',
  'crd',
  'skip-webhook-label',
  'rbac-escalation',
  'reserved-secret',
  'personal-secret-ref',
  'psa-violation',
  'unverifiable',
];

function resource(
  overrides: Partial<MarketplaceInstallResource>,
): MarketplaceInstallResource {
  return {
    apiVersion: 'v1',
    kind: 'ConfigMap',
    name: 'config',
    hook: false,
    state: 'free',
    ...overrides,
  };
}

function renderTable(resources: MarketplaceInstallResource[]) {
  return render(
    <TooltipProvider>
      <InstallResourceTable resources={resources} />
    </TooltipProvider>,
  );
}

describe('InstallResourceTable', () => {
  it('labels every verdict of the server', () => {
    renderTable(STATES.map(state => resource({ name: `r-${state}`, state })));
    for (const state of STATES) {
      expect(screen.getByText(RESOURCE_STATE_LABEL[state])).toBeInTheDocument();
    }
  });

  it('shows the reason of the server on hover', async () => {
    const user = userEvent.setup();
    renderTable([
      resource({
        state: 'rbac-escalation',
        message: 'RoleBinding binds the ClusterRole admin',
      }),
    ]);
    await user.hover(screen.getByText('Permission escalation'));
    expect(
      (await screen.findAllByText('RoleBinding binds the ClusterRole admin'))
        .length,
    ).toBeGreaterThan(0);
  });

  it('names the owning release when the server sends no reason', async () => {
    const user = userEvent.setup();
    renderTable([
      resource({ state: 'conflict-release', ownedByRelease: 'ark-tenant' }),
    ]);
    await user.hover(screen.getByText('Owned by another release'));
    expect(
      (await screen.findAllByText('Owned by release ark-tenant')).length,
    ).toBeGreaterThan(0);
  });

  it('marks hook resources', () => {
    renderTable([
      resource({ kind: 'Job', name: 'migrate', hook: true }),
      resource({ name: 'config' }),
    ]);
    expect(screen.getAllByText('Hook')).toHaveLength(1);
  });

  it('renders catalogue names as text', () => {
    renderTable([resource({ name: '<img src=x onerror=alert(1)>' })]);
    expect(
      screen.getByText('<img src=x onerror=alert(1)>'),
    ).toBeInTheDocument();
    expect(document.querySelector('img')).toBeNull();
  });
});
