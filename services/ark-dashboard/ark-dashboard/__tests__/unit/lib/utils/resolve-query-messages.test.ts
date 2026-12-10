import { describe, expect, it } from 'vitest';

import type { QueryMessage } from '@/lib/services/queries';
import { resolveQueryMessages } from '@/lib/utils/resolve-query-messages';

const fetched: QueryMessage[] = [{ role: 'user', content: 'from endpoint' }];
const raw = JSON.stringify([{ role: 'user', content: 'from raw' }]);

describe('resolveQueryMessages', () => {
  it('prefers the fetched messages over raw', () => {
    expect(resolveQueryMessages(fetched, raw)).toEqual(fetched);
  });

  it('prefers raw when the fetched messages are fewer than raw', () => {
    const fullRaw = JSON.stringify([
      { role: 'system', content: 'prompt' },
      { role: 'user', content: 'from raw' },
    ]);

    expect(resolveQueryMessages(fetched, fullRaw)).toEqual([
      { role: 'system', content: 'prompt' },
      { role: 'user', content: 'from raw' },
    ]);
  });

  it('prefers fetched when it has as many messages as raw', () => {
    expect(resolveQueryMessages(fetched, raw)).toEqual(fetched);
  });

  it('falls back to parsed raw when nothing was fetched', () => {
    expect(resolveQueryMessages([], raw)).toEqual([
      { role: 'user', content: 'from raw' },
    ]);
  });

  it('returns undefined when both are empty', () => {
    expect(resolveQueryMessages([], undefined)).toBeUndefined();
    expect(resolveQueryMessages([], '')).toBeUndefined();
  });

  it('returns undefined when raw is malformed', () => {
    expect(resolveQueryMessages([], '{not json')).toBeUndefined();
  });

  it('returns undefined when raw is not an array', () => {
    expect(resolveQueryMessages([], '{"role":"user"}')).toBeUndefined();
  });
});
