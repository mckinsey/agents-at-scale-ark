import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { POST } from '@/app/api/marketplace/[id]/install/route';
import { buildInstallCommand } from '@/lib/services/marketplace-commands';
import { getRawMarketplaceItemById } from '@/lib/services/marketplace-server';
import {
  type GitHubMarketplaceItem,
  transformGitHubItemToMarketplaceItem,
} from '@/lib/services/marketplace-transform';

vi.mock('@/lib/services/marketplace-server', () => ({
  getRawMarketplaceItemById: vi.fn(),
}));

const OFFICIAL_RAW_URL =
  'https://raw.githubusercontent.com/mckinsey/agents-at-scale-marketplace/main/marketplace.json';
const OFFICIAL_GITHUB_URL =
  'https://github.com/mckinsey/agents-at-scale-marketplace/raw/main/marketplace.json';
const CHART =
  'oci://ghcr.io/mckinsey/agents-at-scale-marketplace/charts/phoenix';

interface ParityCase {
  readonly title: string;
  readonly item: GitHubMarketplaceItem;
  readonly source?: string;
  readonly sourceUrl?: string;
}

function service(ark: GitHubMarketplaceItem['ark']): GitHubMarketplaceItem {
  return {
    name: 'phoenix',
    description: 'Observability',
    type: 'service',
    ark,
  };
}

const CASES: readonly ParityCase[] = [
  {
    title: 'service from the official manifest',
    item: service({ chartPath: CHART, helmReleaseName: 'phoenix' }),
    sourceUrl: OFFICIAL_RAW_URL,
  },
  {
    title: 'with ark.namespace',
    item: service({
      chartPath: CHART,
      helmReleaseName: 'phoenix',
      namespace: 'telemetry',
    }),
    sourceUrl: OFFICIAL_RAW_URL,
  },
  {
    title: 'with installArgs',
    item: service({
      chartPath: CHART,
      helmReleaseName: 'phoenix',
      installArgs: ['--create-namespace', '--set', 'replicas=2'],
    }),
    sourceUrl: OFFICIAL_RAW_URL,
  },
  {
    title: 'with ark.namespace and installArgs',
    item: service({
      chartPath: CHART,
      helmReleaseName: 'phoenix',
      namespace: 'telemetry',
      installArgs: ['--create-namespace'],
    }),
    sourceUrl: OFFICIAL_GITHUB_URL,
  },
  {
    title: 'agent with a display name and a catalogue name that is not an id',
    item: {
      name: 'KYC Agent',
      displayName: 'KYC onboarding agent',
      description: 'Agent',
      type: 'agent',
      ark: { chartPath: 'oci://ghcr.io/x/kyc', helmReleaseName: 'kyc-agent' },
    },
    sourceUrl: OFFICIAL_RAW_URL,
  },
  {
    title: 'executor',
    item: {
      name: 'executor-langchain',
      description: 'Executor',
      type: 'executor',
      ark: {
        chartPath: 'oci://ghcr.io/x/langchain',
        helmReleaseName: 'executor-langchain',
      },
    },
    sourceUrl: OFFICIAL_RAW_URL,
  },
  {
    title: 'demo, which has no CLI category',
    item: {
      name: 'demo-bundle',
      description: 'Demo',
      type: 'demo',
      ark: {
        chartPath: 'oci://ghcr.io/x/demo',
        helmReleaseName: 'demo-bundle',
      },
    },
    sourceUrl: OFFICIAL_RAW_URL,
  },
  {
    title: 'item without a type',
    item: {
      name: 'untyped',
      description: 'No type',
      ark: { chartPath: 'oci://ghcr.io/x/untyped', helmReleaseName: 'untyped' },
    },
    sourceUrl: OFFICIAL_RAW_URL,
  },
  {
    title: 'renamed source that points at the official manifest',
    item: service({ chartPath: CHART, helmReleaseName: 'phoenix' }),
    source: 'renamed',
    sourceUrl: OFFICIAL_RAW_URL,
  },
  {
    title: 'source with an unknown manifest URL',
    item: service({ chartPath: CHART, helmReleaseName: 'phoenix' }),
    sourceUrl: 'https://example.org/marketplace.json',
  },
  {
    title: 'source without a URL',
    item: service({ chartPath: CHART, helmReleaseName: 'phoenix' }),
  },
  {
    title: 'item without a chart path',
    item: service({ helmReleaseName: 'phoenix' }),
    sourceUrl: OFFICIAL_RAW_URL,
  },
  {
    title: 'item without a release name',
    item: service({ chartPath: CHART }),
    sourceUrl: OFFICIAL_RAW_URL,
  },
  {
    title: 'item without ark configuration',
    item: { name: 'bare', description: 'Bare', type: 'service' },
    sourceUrl: OFFICIAL_RAW_URL,
  },
  {
    title: 'invalid release name',
    item: service({ chartPath: CHART, helmReleaseName: 'INVALID-NAME' }),
    sourceUrl: OFFICIAL_RAW_URL,
  },
  {
    title: 'release name over 53 characters',
    item: service({ chartPath: CHART, helmReleaseName: 'a'.repeat(54) }),
    sourceUrl: OFFICIAL_RAW_URL,
  },
  {
    title: 'release name ending with a hyphen',
    item: service({ chartPath: CHART, helmReleaseName: 'phoenix-' }),
    sourceUrl: OFFICIAL_RAW_URL,
  },
  {
    title: 'release name with an underscore',
    item: service({ chartPath: CHART, helmReleaseName: 'phoenix_ui' }),
    sourceUrl: OFFICIAL_RAW_URL,
  },
  {
    title: 'namespace with a dot',
    item: service({
      chartPath: CHART,
      helmReleaseName: 'phoenix',
      namespace: 'tele.metry',
    }),
    sourceUrl: OFFICIAL_RAW_URL,
  },
  {
    title: 'namespace ending with a hyphen',
    item: service({
      chartPath: CHART,
      helmReleaseName: 'phoenix',
      namespace: 'telemetry-',
    }),
    sourceUrl: OFFICIAL_RAW_URL,
  },
  {
    title: 'namespace over 63 characters',
    item: service({
      chartPath: CHART,
      helmReleaseName: 'phoenix',
      namespace: 'a'.repeat(64),
    }),
    sourceUrl: OFFICIAL_RAW_URL,
  },
  {
    title: 'installArgs that is not a list',
    item: service(
      JSON.parse(
        `{"chartPath": "${CHART}", "helmReleaseName": "phoenix", "installArgs": 5}`,
      ),
    ),
    sourceUrl: OFFICIAL_RAW_URL,
  },
  {
    title: 'invalid namespace',
    item: service({
      chartPath: CHART,
      helmReleaseName: 'phoenix',
      namespace: 'INVALID-NS',
    }),
    sourceUrl: OFFICIAL_RAW_URL,
  },
];

async function routeOutcome(testCase: ParityCase, id: string) {
  const source = testCase.source ?? 'agents-at-scale-marketplace';
  vi.mocked(getRawMarketplaceItemById).mockResolvedValueOnce({
    item: testCase.item,
    source,
    sourceLabel: source,
    sourceUrl: testCase.sourceUrl,
  });
  const request = new NextRequest(
    `http://localhost/api/marketplace/${id}/install?namespace=team-a`,
    { method: 'POST', body: JSON.stringify({ mode: 'command' }) },
  );
  const response = await POST(request, { params: Promise.resolve({ id }) });
  const data = await response.json();
  if (response.status !== 200) {
    return { error: data.error };
  }
  return {
    command: {
      name: data.name,
      helmCommand: data.helmCommand,
      arkCommand: data.arkCommand,
    },
  };
}

function clientOutcome(testCase: ParityCase) {
  const item = transformGitHubItemToMarketplaceItem(
    testCase.item,
    false,
    'Label',
    [],
    {
      source: testCase.source ?? 'agents-at-scale-marketplace',
      url: testCase.sourceUrl,
    },
  );
  return { id: item.id, result: buildInstallCommand(item.id, item.catalog!) };
}

describe('buildInstallCommand parity with the install route', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each(CASES)('$title', async testCase => {
    const { id, result } = clientOutcome(testCase);
    const expected = await routeOutcome(testCase, id);
    expect(result).toEqual(expected);
  });
});
