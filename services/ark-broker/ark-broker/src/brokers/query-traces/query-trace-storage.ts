export type QueryTraceInput = {
  queryUid: string;
  namespace: string;
  queryName: string;
  conversationId?: string;
  messages: unknown[];
};

export type QueryTrace = QueryTraceInput & {
  storedAt: string;
};

export interface QueryTraceStorage {
  readonly durable: boolean;
  init?(): Promise<void>;
  close?(): void;
  put(trace: QueryTraceInput): Promise<QueryTrace>;
  get(queryUid: string): Promise<QueryTrace | undefined>;
  delete(queryUid: string): Promise<boolean>;
  save(): Promise<void>;
  cachedItemCount?(): number;
}
