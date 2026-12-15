import request from 'supertest';
import {loadConfig} from '../src/config/index.js';
import {createLogger} from '../src/logging/logger.js';
import {buildApp} from '../src/server.js';
import {createMessageStream} from '../src/brokers/stream/message-stream-factory.js';
import {createChunkStream} from '../src/brokers/stream/chunk-stream-factory.js';
import {createEventStream} from '../src/brokers/stream/event-stream-factory.js';
import {createSessionsStorage} from '../src/brokers/sessions/sessions-storage-factory.js';
import {createQueryTraceStorage} from '../src/brokers/query-traces/query-trace-storage-factory.js';

const config = loadConfig({QUERY_TRACE_MAX_BODY_BYTES: '20971520'});
const smallBodyConfig = loadConfig({QUERY_TRACE_MAX_BODY_BYTES: '1024'});
const logger = createLogger({level: 'silent', pretty: false});
const queryTraceStorage = createQueryTraceStorage(config, logger);
const {app} = buildApp({
  config,
  logger,
  version: 'test',
  messageStream: createMessageStream(config, logger),
  chunkStream: createChunkStream(config, logger),
  eventStream: createEventStream(config, logger),
  sessionsStorage: createSessionsStorage(config, logger),
  queryTraceStorage,
});

const body = {
  namespace: 'default',
  query_name: 'q1',
  conversation_id: 'conv-1',
  messages: [
    {role: 'assistant', content: '', tool_calls: [{id: 'call-1'}]},
    {role: 'tool', tool_call_id: 'call-1', content: 'result'},
    {role: 'assistant', content: 'answer'},
  ],
};

describe('/query-traces', () => {
  afterEach(async () => {
    await queryTraceStorage.delete('uid-1');
  });

  test('stores a trace and returns it with its messages', async () => {
    const put = await request(app)
      .put('/query-traces/uid-1')
      .send(body)
      .expect(200);
    expect(put.body).toMatchObject({
      query_uid: 'uid-1',
      namespace: 'default',
      query_name: 'q1',
      message_count: 3,
    });
    expect(put.body.messages).toBeUndefined();
    expect(put.body.durable).toBe(false);

    const get = await request(app).get('/query-traces/uid-1').expect(200);

    expect(get.body).toMatchObject({
      query_uid: 'uid-1',
      query_name: 'q1',
      conversation_id: 'conv-1',
      messages: body.messages,
    });
  });

  test('answers 404 for a query without a trace', async () => {
    const res = await request(app).get('/query-traces/missing').expect(404);

    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  test('rejects a body without messages', async () => {
    const res = await request(app)
      .put('/query-traces/uid-1')
      .send({namespace: 'default', query_name: 'q1'})
      .expect(400);

    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  test('accepts a trace larger than the 10mb limit of the other routes', async () => {
    const large = {
      ...body,
      messages: [{role: 'tool', content: 'x'.repeat(11 * 1024 * 1024)}],
    };

    await request(app).put('/query-traces/uid-1').send(large).expect(200);
  });

  test('answers 200 on delete even when no trace exists', async () => {
    await request(app).put('/query-traces/uid-1').send(body).expect(200);

    const first = await request(app).delete('/query-traces/uid-1').expect(200);
    const second = await request(app).delete('/query-traces/uid-1').expect(200);

    expect(first.body.removed).toBe(true);
    expect(second.body.removed).toBe(false);
    await request(app).get('/query-traces/uid-1').expect(404);
  });

  test('answers 413 in the JSON error shape for a trace over the body limit', async () => {
    const {app: smallApp} = buildApp({
      config: smallBodyConfig,
      logger,
      version: 'test',
      messageStream: createMessageStream(smallBodyConfig, logger),
      chunkStream: createChunkStream(smallBodyConfig, logger),
      eventStream: createEventStream(smallBodyConfig, logger),
      sessionsStorage: createSessionsStorage(smallBodyConfig, logger),
      queryTraceStorage: createQueryTraceStorage(smallBodyConfig, logger),
    });
    const large = {...body, messages: [{content: 'x'.repeat(4096)}]};

    const res = await request(smallApp)
      .put('/query-traces/uid-1')
      .send(large)
      .expect(413)
      .expect('Content-Type', /json/);

    expect(res.body.error.code).toBe('REQUEST_ERROR');
    expect(res.body.error.requestId).toEqual(expect.any(String));
  });

  test('answers 400 in the JSON error shape for a malformed body', async () => {
    const res = await request(app)
      .put('/query-traces/uid-1')
      .set('Content-Type', 'application/json')
      .send('{"messages": [')
      .expect(400)
      .expect('Content-Type', /json/);

    expect(res.body.error.code).toBe('REQUEST_ERROR');
  });
});
