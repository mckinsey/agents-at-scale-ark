import { describe, expect, it } from 'vitest';

import { installStages } from '@/components/marketplace/install-stage-list';

function states(record: Parameters<typeof installStages>[0]) {
  return installStages(record).map(stage => `${stage.id}:${stage.state}`);
}

describe('installStages', () => {
  it('runs the stage the server reports', () => {
    expect(states({ state: 'installing', stage: 'apply' })).toEqual([
      'resolve:done',
      'apply:running',
      'ready:pending',
    ]);
    expect(states({ state: 'installing', stage: 'ready' })).toEqual([
      'resolve:done',
      'apply:done',
      'ready:running',
    ]);
  });

  it('starts at resolve when the server has no stage yet', () => {
    expect(states({ state: 'installing' })).toEqual([
      'resolve:running',
      'apply:pending',
      'ready:pending',
    ]);
  });

  it('fails the stage the server reports', () => {
    expect(states({ state: 'failed', failedStage: 'apply' })).toEqual([
      'resolve:done',
      'apply:failed',
      'ready:pending',
    ]);
    expect(states({ state: 'timed-out', failedStage: 'ready' })).toEqual([
      'resolve:done',
      'apply:done',
      'ready:failed',
    ]);
    expect(states({ state: 'failed' })).toEqual([
      'resolve:failed',
      'apply:pending',
      'ready:pending',
    ]);
  });

  it('completes every stage once installed', () => {
    expect(states({ state: 'installed' })).toEqual([
      'resolve:done',
      'apply:done',
      'ready:done',
    ]);
  });
});
