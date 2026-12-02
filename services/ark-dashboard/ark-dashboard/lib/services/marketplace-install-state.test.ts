import { describe, expect, it } from 'vitest';

import type { MarketplaceItem } from '@/lib/api/generated/marketplace-types';
import {
  findInstallRecord,
  installReleaseOf,
  isInstalledState,
  resolveInstallState,
} from '@/lib/services/marketplace-install-state';
import type { MarketplaceInstallRecord } from '@/lib/services/marketplace-installs';

function item(overrides: Partial<MarketplaceItem> = {}): MarketplaceItem {
  return {
    id: 'phoenix',
    name: 'Phoenix',
    description: '',
    shortDescription: '',
    category: 'observability',
    type: 'service',
    version: '1.0.0',
    author: 'Ark',
    status: 'available',
    featured: false,
    downloads: 0,
    tags: [],
    createdAt: '',
    updatedAt: '',
    catalog: {
      source: 'official',
      name: 'phoenix',
      helmReleaseName: 'phoenix-release',
      installable: true,
    },
    ...overrides,
  };
}

function record(
  overrides: Partial<MarketplaceInstallRecord> = {},
): MarketplaceInstallRecord {
  return {
    release: 'phoenix-release',
    state: 'installed',
    events: [],
    ...overrides,
  };
}

describe('installReleaseOf', () => {
  it('uses ark.helmReleaseName, then the catalogue name', () => {
    expect(installReleaseOf(item().catalog!)).toBe('phoenix-release');
    expect(
      installReleaseOf({
        source: 'official',
        name: 'phoenix',
        installable: true,
      }),
    ).toBe('phoenix');
  });
});

describe('findInstallRecord', () => {
  it('matches a release installed from the CLI, which has no source', () => {
    const cli = record();
    expect(findInstallRecord(item(), [cli])).toBe(cli);
  });

  it('matches by source and name when the record has them', () => {
    const ours = record({ source: 'official', itemName: 'phoenix' });
    expect(findInstallRecord(item(), [ours])).toBe(ours);
  });

  it('ignores a record whose source or name differs', () => {
    expect(
      findInstallRecord(item(), [
        record({ source: 'official', itemName: 'other' }),
      ]),
    ).toBeUndefined();
    expect(
      findInstallRecord(item(), [
        record({ source: 'internal', itemName: 'phoenix' }),
      ]),
    ).toBeUndefined();
  });

  it('ignores a record of another item with the same release', () => {
    const other = record({ source: 'internal', itemName: 'phoenix-fork' });
    expect(findInstallRecord(item(), [other])).toBeUndefined();
  });

  it('ignores records of other releases and items without catalogue fields', () => {
    expect(
      findInstallRecord(item(), [record({ release: 'langfuse' })]),
    ).toBeUndefined();
    expect(
      findInstallRecord(item({ catalog: undefined }), [record()]),
    ).toBeUndefined();
    expect(findInstallRecord(item(), undefined)).toBeUndefined();
  });
});

describe('resolveInstallState', () => {
  it('takes the state from the server record', () => {
    expect(resolveInstallState(item(), [record({ state: 'installing' })])).toBe(
      'installing',
    );
    expect(
      resolveInstallState(item(), [record({ state: 'platform-managed' })]),
    ).toBe('platform-managed');
  });

  it('lets the server win over the badge of today', () => {
    expect(
      resolveInstallState(item({ status: 'installed' }), [
        record({ state: 'failed' }),
      ]),
    ).toBe('failed');
    expect(
      resolveInstallState(item({ status: 'available' }), [
        record({ state: 'installed' }),
      ]),
    ).toBe('installed');
  });

  it('falls back to the badge of today without a record', () => {
    expect(resolveInstallState(item({ status: 'installed' }), [])).toBe(
      'installed',
    );
    expect(resolveInstallState(item(), [])).toBe('installable');
    expect(resolveInstallState(item(), undefined)).toBe('installable');
  });
});

describe('isInstalledState', () => {
  it('counts platform managed releases as installed', () => {
    expect(isInstalledState('installed')).toBe(true);
    expect(isInstalledState('platform-managed')).toBe(true);
    expect(isInstalledState('installing')).toBe(false);
    expect(isInstalledState('failed')).toBe(false);
    expect(isInstalledState('timed-out')).toBe(false);
    expect(isInstalledState('installable')).toBe(false);
  });
});
