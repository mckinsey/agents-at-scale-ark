import express from 'express';
import cors from 'cors';
import type {AppConfig} from './config/index.js';
import type {Logger} from './logging/logger.js';
import {
  createErrorHandler,
  notFoundHandler,
} from './http/middleware/error-handler.js';
import {createHttpLogger} from './http/middleware/http-logger.js';
import {requestId} from './http/middleware/request-id.js';
import {MemoryBroker} from './brokers/memory-broker.js';
import type {MessageStream} from './brokers/stream/message-stream.js';
import type {EventStream} from './brokers/event-broker.js';
import {type Db, pingDb} from './db/db.js';
import type {RedisClient} from './redis/redis.js';
import {pingRedis} from './redis/redis.js';
import {CompletionChunkBroker} from './brokers/chunks-broker.js';
import type {ChunkStream} from './brokers/stream/chunk-stream.js';
import {TraceBroker} from './brokers/trace-broker.js';
import {EventBroker} from './brokers/event-broker.js';
import {
  SessionsBroker,
  type SessionsStorage,
} from './brokers/sessions-broker.js';
import {createMemoryRouter} from './http/routes/memory/index.js';
import {createStreamRouter} from './http/routes/stream/index.js';
import {createTracesRouter} from './http/routes/traces/index.js';
import {createEventsRouter} from './http/routes/events/index.js';
import {createSessionsRouter} from './http/routes/sessions/index.js';
import {createQueryTracesRouter} from './http/routes/query-traces/index.js';
import type {QueryTraceStorage} from './brokers/query-traces/query-trace-storage.js';
import {createOTLPRouter} from './http/routes/otlp.js';
import {createMetricsRouter} from './http/routes/metrics/index.js';
import {createMetricsRegistry} from './metrics/registry.js';
import {setupSwagger} from './http/swagger.js';

export type Brokers = {
  memory: MemoryBroker;
  chunks: CompletionChunkBroker;
  traces: TraceBroker;
  events: EventBroker;
  sessions: SessionsBroker;
};

export type AppBundle = {
  app: express.Express;
  brokers: Brokers;
};

export function buildApp(deps: {
  config: AppConfig;
  logger: Logger;
  version: string;
  messageStream: MessageStream;
  chunkStream: ChunkStream;
  eventStream: EventStream;
  sessionsStorage: SessionsStorage;
  queryTraceStorage: QueryTraceStorage;
  db?: Db;
  redis?: RedisClient;
}): AppBundle {
  const {
    config,
    logger,
    version,
    messageStream,
    chunkStream,
    eventStream,
    sessionsStorage,
    queryTraceStorage,
    db,
    redis,
  } = deps;
  const app = express();

  const memory = new MemoryBroker(messageStream);
  const chunks = new CompletionChunkBroker(chunkStream);
  const traces = new TraceBroker(logger.child({broker: 'traces'}), {
    path: config.persistence.traceFilePath,
    maxBytes: config.limits.traceMaxBytes,
  });
  const events = new EventBroker(eventStream);
  const sessions = new SessionsBroker(sessionsStorage);

  const metricsRegistry = createMetricsRegistry({
    messages: messageStream.cachedItemCount?.bind(messageStream),
    chunks: chunkStream.cachedItemCount?.bind(chunkStream),
    spans: traces.cachedItemCount.bind(traces),
    events: eventStream.cachedItemCount?.bind(eventStream),
    sessions: sessionsStorage.cachedItemCount?.bind(sessionsStorage),
    sessionQueries: sessionsStorage.cachedQueryCount?.bind(sessionsStorage),
    queryTraces: queryTraceStorage.cachedItemCount?.bind(queryTraceStorage),
  });

  logger.info('brokers initialized');

  app.use(cors());
  app.use(requestId);
  app.use(createHttpLogger(logger));
  app.use(
    '/query-traces',
    express.json({
      limit: config.limits.queryTraceMaxBodyBytes,
    }) as express.RequestHandler
  );
  app.use(express.json({limit: '10mb'}) as express.RequestHandler);

  app.get('/health', (_req, res) => {
    res.status(200).send('OK');
  });

  app.get('/readyz', async (_req, res) => {
    try {
      await Promise.all([
        db ? pingDb(db) : Promise.resolve(),
        redis ? pingRedis(redis) : Promise.resolve(),
      ]);
      res.status(200).send('OK');
    } catch (err) {
      logger.warn({err}, 'readyz ping failed');
      res.status(503).send('Service Unavailable');
    }
  });

  app.use('/metrics', createMetricsRouter(metricsRegistry));
  app.use('/', createMemoryRouter(memory, sessions));
  app.use(
    '/stream',
    createStreamRouter(chunks, config.server.streamIdleTimeoutMs)
  );
  app.use('/traces', createTracesRouter(traces));
  app.use('/events', createEventsRouter(events, sessions));
  app.use('/sessions', createSessionsRouter(sessions));
  app.use('/query-traces', createQueryTracesRouter(queryTraceStorage));
  app.use('/v1', createOTLPRouter(traces, logger.child({route: 'otlp'})));

  setupSwagger(app, {
    logger,
    version,
    host: config.server.host,
    port: config.server.port,
  });

  app.use(createErrorHandler({includeStack: config.nodeEnv === 'development'}));
  app.use(notFoundHandler);

  return {app, brokers: {memory, chunks, traces, events, sessions}};
}
