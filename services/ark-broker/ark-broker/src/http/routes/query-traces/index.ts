import {Router} from 'express';
import type {QueryTraceStorage} from '@ark-broker/brokers/query-traces/query-trace-storage.js';
import {sendValidationError} from '@ark-broker/http/routes/errors.js';
import {putQueryTraceBodySchema, queryTraceParamsSchema} from './schemas.js';
import {
  handleDeleteQueryTrace,
  handleGetQueryTrace,
  handlePutQueryTrace,
} from './handlers.js';

export function createQueryTracesRouter(storage: QueryTraceStorage): Router {
  const router = Router();

  router.put<{query_uid: string}>('/:query_uid', async (req, res) => {
    const params = queryTraceParamsSchema.safeParse(req.params);
    if (!params.success) {
      sendValidationError(res, params.error, req.id, 'params');
      return;
    }
    const body = putQueryTraceBodySchema.safeParse(req.body);
    if (!body.success) {
      sendValidationError(res, body.error, req.id);
      return;
    }
    await handlePutQueryTrace(
      req,
      res,
      storage,
      params.data.query_uid,
      body.data
    );
  });

  router.get<{query_uid: string}>('/:query_uid', async (req, res) => {
    const params = queryTraceParamsSchema.safeParse(req.params);
    if (!params.success) {
      sendValidationError(res, params.error, req.id, 'params');
      return;
    }
    await handleGetQueryTrace(req, res, storage, params.data.query_uid);
  });

  router.delete<{query_uid: string}>('/:query_uid', async (req, res) => {
    const params = queryTraceParamsSchema.safeParse(req.params);
    if (!params.success) {
      sendValidationError(res, params.error, req.id, 'params');
      return;
    }
    await handleDeleteQueryTrace(req, res, storage, params.data.query_uid);
  });

  return router;
}
