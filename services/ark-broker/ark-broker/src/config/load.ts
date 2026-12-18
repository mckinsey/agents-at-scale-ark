import type {AppConfig} from './types.js';
import {envSchema} from './schema.js';

export function loadConfig(env: Record<string, string | undefined>): AppConfig {
  const parsed = envSchema.parse(env);
  const chunkTtlSeconds =
    parsed.CHUNK_TTL_SECONDS ?? parsed.REDIS_STREAM_TTL_SECONDS;
  return Object.freeze({
    nodeEnv: parsed.NODE_ENV,
    logLevel: parsed.LOG_LEVEL,
    server: Object.freeze({
      port: parsed.PORT,
      host: parsed.HOST,
      requestTimeoutMs: parsed.REQUEST_TIMEOUT_MS,
      shutdownDrainTimeoutMs: parsed.SHUTDOWN_DRAIN_TIMEOUT_MS,
      streamIdleTimeoutMs: parsed.STREAM_IDLE_TIMEOUT_MS,
    }),
    limits: Object.freeze({
      messageMaxBytes: parsed.MESSAGE_MAX_BYTES,
      eventMaxBytes: parsed.EVENT_MAX_BYTES,
      chunkMaxBytes: parsed.CHUNK_MAX_BYTES,
      traceMaxBytes: parsed.TRACE_MAX_BYTES,
      chunkTtlSeconds,
      queryTraceMaxBytes: parsed.QUERY_TRACE_MAX_BYTES,
      queryTraceMaxBodyBytes: parsed.QUERY_TRACE_MAX_BODY_BYTES,
      queryTraceTtlSeconds: parsed.QUERY_TRACE_TTL_SECONDS,
    }),
    persistence: Object.freeze({
      memoryFilePath: parsed.MEMORY_FILE_PATH,
      streamFilePath: parsed.STREAM_FILE_PATH,
      traceFilePath: parsed.TRACE_FILE_PATH,
      eventFilePath: parsed.EVENT_FILE_PATH,
      sessionsFilePath: parsed.SESSIONS_FILE_PATH,
      queryTraceFilePath: parsed.QUERY_TRACE_FILE_PATH,
    }),
    backends: Object.freeze({
      message: parsed.MESSAGE_BACKEND,
      messageVisibilityTtlSeconds: parsed.MESSAGE_VISIBILITY_TTL_SECONDS,
      event: parsed.EVENT_BACKEND,
      eventVisibilityTtlSeconds: parsed.EVENT_VISIBILITY_TTL_SECONDS,
      chunk: parsed.CHUNK_BACKEND,
      sessions: parsed.SESSIONS_BACKEND,
      sessionsVisibilityTtlSeconds: parsed.SESSIONS_VISIBILITY_TTL_SECONDS,
      queryTrace: parsed.QUERY_TRACE_BACKEND,
    }),
    database: Object.freeze({
      url: parsed.DATABASE_URL,
      poolMax: parsed.DATABASE_POOL_MAX,
      connectTimeoutMs: parsed.DATABASE_CONNECT_TIMEOUT_MS,
      statementTimeoutMs: parsed.DATABASE_STATEMENT_TIMEOUT_MS,
      debugQueries: parsed.DATABASE_DEBUG_QUERIES,
      sslRootCertPath: parsed.DATABASE_SSL_ROOT_CERT_PATH,
      reapIntervalSeconds: parsed.ROW_REAP_INTERVAL_SECONDS,
      reapBatchSize: parsed.ROW_REAP_BATCH_SIZE,
    }),
    redis: Object.freeze({
      url: parsed.REDIS_URL,
      username: parsed.REDIS_USERNAME,
      password: parsed.REDIS_PASSWORD,
      tlsCaCertPath: parsed.REDIS_TLS_CA_CERT_PATH,
      keyPrefix: parsed.REDIS_KEY_PREFIX,
      streamTtlSeconds: chunkTtlSeconds,
      connectTimeoutMs: parsed.REDIS_CONNECT_TIMEOUT_MS,
      debugCommands: parsed.REDIS_DEBUG_COMMANDS,
    }),
  });
}
