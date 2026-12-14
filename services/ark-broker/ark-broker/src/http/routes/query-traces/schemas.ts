import {z} from 'zod';

export const queryTraceParamsSchema = z.object({
  query_uid: z.string().min(1).max(128),
});
export type QueryTraceParams = z.infer<typeof queryTraceParamsSchema>;

export const putQueryTraceBodySchema = z.object({
  namespace: z.string().min(1),
  query_name: z.string().min(1),
  conversation_id: z.string().optional(),
  messages: z.array(z.unknown()),
});
export type PutQueryTraceBody = z.infer<typeof putQueryTraceBodySchema>;
