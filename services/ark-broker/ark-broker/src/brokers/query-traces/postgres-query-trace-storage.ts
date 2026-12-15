import type postgres from 'postgres';
import type {Db} from '@ark-broker/db/db.js';
import type {
  QueryTrace,
  QueryTraceInput,
  QueryTraceStorage,
} from './query-trace-storage.js';

type QueryTraceRow = {
  query_uid: string;
  namespace: string;
  query_name: string;
  conversation_id: string | null;
  messages: unknown[];
  stored_at: Date;
};

function rowToTrace(row: QueryTraceRow): QueryTrace {
  return {
    queryUid: row.query_uid,
    namespace: row.namespace,
    queryName: row.query_name,
    ...(row.conversation_id ? {conversationId: row.conversation_id} : {}),
    messages: row.messages,
    storedAt: row.stored_at.toISOString(),
  };
}

function withoutNulCharacters(value: unknown): unknown {
  if (typeof value === 'string') return value.replaceAll('\u0000', '');
  if (Array.isArray(value)) return value.map(withoutNulCharacters);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        withoutNulCharacters(key),
        withoutNulCharacters(entry),
      ])
    );
  }
  return value;
}

export class PostgresQueryTraceStorage implements QueryTraceStorage {
  readonly durable = true;

  constructor(
    private readonly db: Db,
    private readonly ttlSeconds: number
  ) {}

  async put(input: QueryTraceInput): Promise<QueryTrace> {
    const rows = await this.db<QueryTraceRow[]>`
      INSERT INTO query_traces (query_uid, namespace, query_name, conversation_id, messages, expires_at)
      VALUES (
        ${input.queryUid},
        ${input.namespace},
        ${input.queryName},
        ${input.conversationId ?? null},
        ${this.db.json(withoutNulCharacters(input.messages) as postgres.JSONValue)},
        now() + make_interval(secs => ${this.ttlSeconds})
      )
      ON CONFLICT (query_uid) DO UPDATE SET
        namespace = EXCLUDED.namespace,
        query_name = EXCLUDED.query_name,
        conversation_id = EXCLUDED.conversation_id,
        messages = EXCLUDED.messages,
        stored_at = now(),
        expires_at = EXCLUDED.expires_at
      RETURNING query_uid, namespace, query_name, conversation_id, messages, stored_at
    `;
    return rowToTrace(rows[0]!);
  }

  async get(queryUid: string): Promise<QueryTrace | undefined> {
    const rows = await this.db<QueryTraceRow[]>`
      SELECT query_uid, namespace, query_name, conversation_id, messages, stored_at
      FROM query_traces
      WHERE query_uid = ${queryUid} AND expires_at > now()
    `;
    return rows[0] ? rowToTrace(rows[0]) : undefined;
  }

  async delete(queryUid: string): Promise<boolean> {
    const result = await this.db`
      DELETE FROM query_traces WHERE query_uid = ${queryUid}
    `;
    return result.count > 0;
  }

  async save(): Promise<void> {}
}
