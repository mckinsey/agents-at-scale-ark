import request from 'supertest';
import {loadConfig} from '../src/config/index.js';
import {createLogger} from '../src/logging/logger.js';
import {buildApp} from '../src/server.js';
import {createMessageStream} from '../src/brokers/stream/message-stream-factory.js';
import {createChunkStream} from '../src/brokers/stream/chunk-stream-factory.js';
import {createEventStream} from '../src/brokers/stream/event-stream-factory.js';
import {createSessionsStorage} from '../src/brokers/sessions/sessions-storage-factory.js';
import {createQueryTraceStorage} from '../src/brokers/query-traces/query-trace-storage-factory.js';

const config = loadConfig({STREAM_IDLE_TIMEOUT_MS: '1000'});
const logger = createLogger({level: 'silent', pretty: false});
const {app} = buildApp({
  config,
  logger,
  version: 'test',
  messageStream: createMessageStream(config, logger),
  chunkStream: createChunkStream(config, logger),
  eventStream: createEventStream(config, logger),
  sessionsStorage: createSessionsStorage(config, logger),
  queryTraceStorage: createQueryTraceStorage(config, logger),
});

describe('Stream Timeout', () => {
  test('should send SSE error event with [DONE] on timeout', async () => {
    const response = await request(app)
      .get('/stream/nonexistent-query') // idle timeout armed at 1s via config
      .set('Accept', 'text/event-stream');

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/event-stream');

    // Should contain the idle-timeout error event, tagged with a distinct code
    // so consumers can tell it from a real query failure.
    expect(response.text).toContain('data: {"error":{');
    expect(response.text).toContain('inactivity');
    expect(response.text).toContain('"type":"timeout_error"');
    expect(response.text).toContain('"code":"stream_idle_timeout"');

    // Must end with [DONE] marker
    expect(response.text).toContain('data: [DONE]');
  }, 10000); // 10 second jest timeout
});
