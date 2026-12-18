import {mkdtempSync, rmSync} from 'fs';
import {join} from 'path';
import {tmpdir} from 'os';
import {createLogger} from '@ark-broker/logging/logger.js';
import {InMemoryQueryTraceStorage} from '../in-memory-query-trace-storage.js';
import type {QueryTraceInput} from '../query-trace-storage.js';

const silentLogger = createLogger({level: 'silent', pretty: false});

function trace(overrides: Partial<QueryTraceInput> = {}): QueryTraceInput {
  return {
    queryUid: 'uid-1',
    namespace: 'default',
    queryName: 'q1',
    conversationId: 'conv-1',
    messages: [{role: 'assistant', content: 'hello'}],
    ...overrides,
  };
}

function storage(
  opts: Partial<{path: string; maxBytes: number; ttlSeconds: number}> = {}
): InMemoryQueryTraceStorage {
  return new InMemoryQueryTraceStorage(silentLogger, {
    maxBytes: 1024 * 1024,
    ttlSeconds: 3600,
    ...opts,
  });
}

describe('InMemoryQueryTraceStorage', () => {
  it('returns a stored trace by query UID', async () => {
    const store = storage();

    const stored = await store.put(trace());

    expect(stored.storedAt).toEqual(expect.any(String));
    await expect(store.get('uid-1')).resolves.toEqual(stored);
    await expect(store.get('uid-2')).resolves.toBeUndefined();
  });

  it('replaces the trace when the same query writes again', async () => {
    const store = storage();
    await store.put(trace({messages: [{content: 'before approval'}]}));

    await store.put(trace({messages: [{content: 'after approval'}]}));

    expect((await store.get('uid-1'))?.messages).toEqual([
      {content: 'after approval'},
    ]);
    expect(store.cachedItemCount()).toBe(1);
  });

  it('keeps a re-created query with the same name apart', async () => {
    const store = storage();
    await store.put(trace({queryUid: 'old', messages: [{content: 'old'}]}));
    await store.put(trace({queryUid: 'new', messages: [{content: 'new'}]}));

    expect((await store.get('old'))?.messages).toEqual([{content: 'old'}]);
    expect((await store.get('new'))?.messages).toEqual([{content: 'new'}]);
  });

  it('deletes a trace and reports whether one existed', async () => {
    const store = storage();
    await store.put(trace());

    await expect(store.delete('uid-1')).resolves.toBe(true);
    await expect(store.delete('uid-1')).resolves.toBe(false);
    await expect(store.get('uid-1')).resolves.toBeUndefined();
  });

  it('evicts the oldest traces once the byte budget is exceeded', async () => {
    const store = storage({maxBytes: 600});
    const big = [{content: 'x'.repeat(300)}];

    await store.put(trace({queryUid: 'a', messages: big}));
    await store.put(trace({queryUid: 'b', messages: big}));

    await expect(store.get('a')).resolves.toBeUndefined();
    await expect(store.get('b')).resolves.toBeDefined();
  });

  it('hides traces older than the TTL', async () => {
    jest.useFakeTimers();
    try {
      const store = storage({ttlSeconds: 60});
      await store.put(trace());

      jest.advanceTimersByTime(61_000);

      await expect(store.get('uid-1')).resolves.toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('reloads traces from its file after a restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'query-traces-'));
    try {
      const path = join(dir, 'query-traces.jsonl');
      const first = storage({path});
      await first.init();
      await first.put(trace());
      await first.save();
      first.close();

      const second = storage({path});
      await second.init();

      expect((await second.get('uid-1'))?.messages).toEqual(trace().messages);
      second.close();
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  });

  it('is never durable, because the byte budget can evict a trace', () => {
    expect(storage().durable).toBe(false);
    expect(storage({path: '/tmp/never-written.jsonl'}).durable).toBe(false);
  });

  it('applies a delete issued during a write after that write', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'query-traces-'));
    try {
      const store = storage({path: join(dir, 'query-traces.jsonl')});
      await store.init();
      await store.put(trace({messages: [{content: 'first'}]}));

      const [, removed] = await Promise.all([
        store.put(trace({messages: [{content: 'second'}]})),
        store.delete('uid-1'),
      ]);

      expect(removed).toBe(true);
      await expect(store.get('uid-1')).resolves.toBeUndefined();
      store.close();
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  });

  it('keeps one trace per query when writes overlap', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'query-traces-'));
    try {
      const store = storage({path: join(dir, 'query-traces.jsonl')});
      await store.init();
      await store.put(trace({messages: [{content: 'first'}]}));

      await Promise.all([
        store.put(trace({messages: [{content: 'second'}]})),
        store.put(trace({messages: [{content: 'third'}]})),
      ]);

      expect(store.cachedItemCount()).toBe(1);
      expect((await store.get('uid-1'))?.messages).toEqual([
        {content: 'third'},
      ]);
      store.close();
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  });
});
