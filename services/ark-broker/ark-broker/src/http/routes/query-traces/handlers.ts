import type {Request, Response} from 'express';
import type {
  QueryTrace,
  QueryTraceStorage,
} from '@ark-broker/brokers/query-traces/query-trace-storage.js';
import {sendInternalError} from '@ark-broker/http/routes/errors.js';
import type {PutQueryTraceBody} from './schemas.js';

function traceSummary(
  trace: QueryTrace,
  durable: boolean
): Record<string, unknown> {
  return {
    query_uid: trace.queryUid,
    namespace: trace.namespace,
    query_name: trace.queryName,
    conversation_id: trace.conversationId,
    message_count: trace.messages.length,
    stored_at: trace.storedAt,
    durable,
  };
}

export async function handlePutQueryTrace(
  req: Request,
  res: Response,
  storage: QueryTraceStorage,
  queryUid: string,
  body: PutQueryTraceBody
): Promise<void> {
  try {
    const trace = await storage.put({
      queryUid,
      namespace: body.namespace,
      queryName: body.query_name,
      conversationId: body.conversation_id,
      messages: body.messages,
    });
    await storage.save();
    res.json(traceSummary(trace, storage.durable));
  } catch (error) {
    req.log.error({err: error, queryUid}, 'failed to store query trace');
    sendInternalError(res, req.id);
  }
}

export async function handleGetQueryTrace(
  req: Request,
  res: Response,
  storage: QueryTraceStorage,
  queryUid: string
): Promise<void> {
  try {
    const trace = await storage.get(queryUid);
    if (!trace) {
      res.status(404).json({
        error: {
          code: 'NOT_FOUND',
          message: 'Query trace not found',
          requestId: req.id === undefined ? undefined : String(req.id),
        },
      });
      return;
    }
    res.json({
      ...traceSummary(trace, storage.durable),
      messages: trace.messages,
    });
  } catch (error) {
    req.log.error({err: error, queryUid}, 'failed to read query trace');
    sendInternalError(res, req.id);
  }
}

export async function handleDeleteQueryTrace(
  req: Request,
  res: Response,
  storage: QueryTraceStorage,
  queryUid: string
): Promise<void> {
  try {
    const removed = await storage.delete(queryUid);
    await storage.save();
    res.json({status: 'success', removed});
  } catch (error) {
    req.log.error({err: error, queryUid}, 'failed to delete query trace');
    sendInternalError(res, req.id);
  }
}
