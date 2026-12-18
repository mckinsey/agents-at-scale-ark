import {usePgContainer} from '../../../db/__tests__/testHelpers/pg-testcontainer.js';
import {PostgresQueryTraceStorage} from '../postgres-query-trace-storage.js';
import type {QueryTraceInput} from '../query-trace-storage.js';

jest.setTimeout(120_000);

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

describe('PostgresQueryTraceStorage', () => {
  const {db} = usePgContainer();

  it('returns a stored trace by query UID', async () => {
    const store = new PostgresQueryTraceStorage(db(), 3600);

    const stored = await store.put(trace());

    expect(stored).toMatchObject(trace());
    await expect(store.get('uid-1')).resolves.toEqual(stored);
    await expect(store.get('uid-2')).resolves.toBeUndefined();
  });

  it('replaces the trace when the same query writes again', async () => {
    const store = new PostgresQueryTraceStorage(db(), 3600);
    await store.put(trace({messages: [{content: 'before approval'}]}));

    await store.put(
      trace({conversationId: undefined, messages: [{content: 'after'}]})
    );

    const got = await store.get('uid-1');
    expect(got?.messages).toEqual([{content: 'after'}]);
    expect(got?.conversationId).toBeUndefined();
  });

  it('deletes a trace and reports whether one existed', async () => {
    const store = new PostgresQueryTraceStorage(db(), 3600);
    await store.put(trace());

    await expect(store.delete('uid-1')).resolves.toBe(true);
    await expect(store.delete('uid-1')).resolves.toBe(false);
  });

  it('hides an expired trace before the reaper removes it', async () => {
    const store = new PostgresQueryTraceStorage(db(), 3600);
    await store.put(trace());
    await db()`UPDATE query_traces SET expires_at = now() - interval '1 second'`;

    await expect(store.get('uid-1')).resolves.toBeUndefined();
  });

  it('is durable', () => {
    expect(new PostgresQueryTraceStorage(db(), 3600).durable).toBe(true);
  });

  it('stores tool output that contains NUL characters', async () => {
    const store = new PostgresQueryTraceStorage(db(), 3600);

    await store.put(
      trace({messages: [{role: 'tool', content: 'binary\u0000output'}]})
    );

    expect((await store.get('uid-1'))?.messages).toEqual([
      {role: 'tool', content: 'binaryoutput'},
    ]);
  });
});
