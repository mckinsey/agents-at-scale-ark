import { describe, expect, it } from 'vitest';

import { storedIsMarketplaceInstallEnabledAtom } from '@/atoms/experimental-features';
import { experimentalFeatureGroups } from '@/components/experimental-features-dialog/experimental-features';

describe('experimentalFeatureGroups', () => {
  it('should include features in the agents group', () => {
    const agentsGroup = experimentalFeatureGroups.find(
      group => group.groupKey === 'agents',
    );

    expect(agentsGroup).toBeDefined();

    expect(agentsGroup?.features).toBeDefined();
  });

  it('should list marketplace install in the UI/UX group', () => {
    const uiGroup = experimentalFeatureGroups.find(
      group => group.groupKey === 'ui-ux',
    );

    expect(
      uiGroup?.features.find(feature => feature.feature === 'Marketplace install')
        ?.atom,
    ).toBe(storedIsMarketplaceInstallEnabledAtom);
  });
});
