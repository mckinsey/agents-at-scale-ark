import type {
  MarketplaceItem,
  MarketplaceItemCatalog,
} from '@/lib/api/generated/marketplace-types';

import type {
  MarketplaceInstallRecord,
  MarketplaceInstallRecordState,
} from './marketplace-installs';

export function installReleaseOf(catalog: MarketplaceItemCatalog): string {
  return catalog.helmReleaseName || catalog.name;
}

function belongsTo(
  record: MarketplaceInstallRecord,
  catalog: MarketplaceItemCatalog,
): boolean {
  if (record.release !== installReleaseOf(catalog)) {
    return false;
  }
  if (record.source && record.itemName) {
    return record.source === catalog.source && record.itemName === catalog.name;
  }
  return true;
}

export function findInstallRecord(
  item: MarketplaceItem,
  records: MarketplaceInstallRecord[] | undefined,
): MarketplaceInstallRecord | undefined {
  const catalog = item.catalog;
  if (!catalog || !records) {
    return undefined;
  }
  return records.find(record => belongsTo(record, catalog));
}

export function resolveInstallState(
  item: MarketplaceItem,
  records: MarketplaceInstallRecord[] | undefined,
): MarketplaceInstallRecordState {
  const record = findInstallRecord(item, records);
  if (record) {
    return record.state;
  }
  return item.status === 'installed' ? 'installed' : 'installable';
}

export function isInstalledState(
  state: MarketplaceInstallRecordState,
): boolean {
  return state === 'installed' || state === 'platform-managed';
}

export function installDisplayName(record: MarketplaceInstallRecord): string {
  return record.itemName ?? record.release;
}
