import {z} from 'zod';

export const envSchema = z
  .object({
    NODE_ENV: z
      .enum(['development', 'production', 'test'])
      .default('production'),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    PORT: z.coerce.number().int().nonnegative().default(8080),
    HOST: z.string().default('0.0.0.0'),
    REQUEST_TIMEOUT_MS: z.coerce.number().int().nonnegative().default(0),
    SHUTDOWN_DRAIN_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .nonnegative()
      .default(10000),
    STREAM_IDLE_TIMEOUT_MS: z.coerce.number().int().positive().default(300000),
    MESSAGE_MAX_BYTES: z.coerce.number().int().positive().default(104857600),
    EVENT_MAX_BYTES: z.coerce.number().int().positive().default(104857600),
    CHUNK_MAX_BYTES: z.coerce.number().int().positive().default(33554432),
    TRACE_MAX_BYTES: z.coerce.number().int().positive().default(33554432),
    QUERY_TRACE_MAX_BYTES: z.coerce
      .number()
      .int()
      .positive()
      .default(104857600),
    QUERY_TRACE_MAX_BODY_BYTES: z.coerce
      .number()
      .int()
      .positive()
      .default(33554432),
    CHUNK_TTL_SECONDS: z.coerce.number().int().positive().optional(),
    MEMORY_FILE_PATH: z.string().min(1).optional(),
    STREAM_FILE_PATH: z.string().min(1).optional(),
    TRACE_FILE_PATH: z.string().min(1).optional(),
    EVENT_FILE_PATH: z.string().min(1).optional(),
    SESSIONS_FILE_PATH: z.string().min(1).optional(),
    QUERY_TRACE_FILE_PATH: z.string().min(1).optional(),
    MESSAGE_BACKEND: z.enum(['memory', 'postgres']).default('memory'),
    DATABASE_URL: z.string().min(1).optional(),
    DATABASE_POOL_MAX: z.coerce.number().int().positive().default(10),
    DATABASE_CONNECT_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(10000),
    DATABASE_STATEMENT_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .positive()
      .default(30000),
    MESSAGE_VISIBILITY_TTL_SECONDS: z.coerce
      .number()
      .int()
      .positive()
      .default(2592000),
    EVENT_BACKEND: z.enum(['memory', 'postgres']).default('memory'),
    EVENT_VISIBILITY_TTL_SECONDS: z.coerce
      .number()
      .int()
      .positive()
      .default(2592000),
    SESSIONS_BACKEND: z.enum(['memory', 'postgres']).default('memory'),
    SESSIONS_VISIBILITY_TTL_SECONDS: z.coerce
      .number()
      .int()
      .positive()
      .default(2592000),
    QUERY_TRACE_BACKEND: z.enum(['memory', 'postgres']).default('memory'),
    QUERY_TRACE_TTL_SECONDS: z.coerce
      .number()
      .int()
      .positive()
      .default(2592000),
    ROW_REAP_INTERVAL_SECONDS: z.coerce
      .number()
      .int()
      .nonnegative()
      .max(2_147_483)
      .default(3600),
    ROW_REAP_BATCH_SIZE: z.coerce.number().int().positive().default(10000),
    DATABASE_DEBUG_QUERIES: z
      .string()
      .default('false')
      .transform((v) => v === 'true'),
    DATABASE_SSL_ROOT_CERT_PATH: z.string().min(1).optional(),
    CHUNK_BACKEND: z.enum(['memory', 'redis']).default('memory'),
    REDIS_URL: z.string().min(1).optional(),
    REDIS_USERNAME: z.string().min(1).optional(),
    REDIS_PASSWORD: z.string().min(1).optional(),
    REDIS_TLS_CA_CERT_PATH: z.string().min(1).optional(),
    REDIS_KEY_PREFIX: z.string().min(1).default('ark-broker'),
    REDIS_STREAM_TTL_SECONDS: z.coerce.number().int().positive().default(3600),
    REDIS_CONNECT_TIMEOUT_MS: z.coerce.number().int().positive().default(10000),
    REDIS_DEBUG_COMMANDS: z
      .string()
      .default('false')
      .transform((v) => v === 'true'),
  })
  .superRefine((data, ctx) => {
    if (
      (data.MESSAGE_BACKEND === 'postgres' ||
        data.EVENT_BACKEND === 'postgres' ||
        data.SESSIONS_BACKEND === 'postgres' ||
        data.QUERY_TRACE_BACKEND === 'postgres') &&
      !data.DATABASE_URL
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'DATABASE_URL is required when MESSAGE_BACKEND=postgres, EVENT_BACKEND=postgres, SESSIONS_BACKEND=postgres, or QUERY_TRACE_BACKEND=postgres',
        path: ['DATABASE_URL'],
      });
    }
    if (
      data.SESSIONS_BACKEND === 'postgres' &&
      (data.MESSAGE_BACKEND !== 'postgres' || data.EVENT_BACKEND !== 'postgres')
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'SESSIONS_BACKEND=postgres requires MESSAGE_BACKEND=postgres and EVENT_BACKEND=postgres, since sessions are materialized from both',
        path: ['SESSIONS_BACKEND'],
      });
    }
    if (
      data.SESSIONS_BACKEND === 'postgres' &&
      data.SESSIONS_VISIBILITY_TTL_SECONDS <
        Math.max(
          data.MESSAGE_VISIBILITY_TTL_SECONDS,
          data.EVENT_VISIBILITY_TTL_SECONDS
        )
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'SESSIONS_VISIBILITY_TTL_SECONDS must be at least as long as MESSAGE_VISIBILITY_TTL_SECONDS and EVENT_VISIBILITY_TTL_SECONDS, so a session is never hidden while the messages and events it indexes are still retained',
        path: ['SESSIONS_VISIBILITY_TTL_SECONDS'],
      });
    }
    if (data.CHUNK_BACKEND === 'redis' && !data.REDIS_URL) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'REDIS_URL is required when CHUNK_BACKEND=redis',
        path: ['REDIS_URL'],
      });
    }
  });

export type ParsedEnv = z.infer<typeof envSchema>;
