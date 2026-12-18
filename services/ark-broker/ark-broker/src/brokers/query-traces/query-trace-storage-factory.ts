import type {AppConfig} from '@ark-broker/config/index.js';
import type {Db} from '@ark-broker/db/db.js';
import type {Logger} from '@ark-broker/logging/logger.js';
import type {QueryTraceStorage} from './query-trace-storage.js';
import {InMemoryQueryTraceStorage} from './in-memory-query-trace-storage.js';
import {PostgresQueryTraceStorage} from './postgres-query-trace-storage.js';

export function createQueryTraceStorage(
  config: AppConfig,
  logger: Logger,
  db?: Db
): QueryTraceStorage {
  if (config.backends.queryTrace === 'postgres') {
    if (!db) {
      throw new Error(
        'QUERY_TRACE_BACKEND=postgres requires a Db, but none was passed to createQueryTraceStorage'
      );
    }
    return new PostgresQueryTraceStorage(
      db,
      config.limits.queryTraceTtlSeconds
    );
  }
  return new InMemoryQueryTraceStorage(
    logger.child({broker: 'memory-query-traces'}),
    {
      path: config.persistence.queryTraceFilePath,
      maxBytes: config.limits.queryTraceMaxBytes,
      ttlSeconds: config.limits.queryTraceTtlSeconds,
    }
  );
}
