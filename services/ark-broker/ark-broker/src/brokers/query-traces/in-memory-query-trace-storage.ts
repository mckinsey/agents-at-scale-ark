import type {Logger} from '@ark-broker/logging/logger.js';
import {InMemoryStream} from '@ark-broker/brokers/stream/in-memory-stream.js';
import type {
  QueryTrace,
  QueryTraceInput,
  QueryTraceStorage,
} from './query-trace-storage.js';

export class InMemoryQueryTraceStorage implements QueryTraceStorage {
  readonly durable: boolean;
  private readonly stream: InMemoryStream<QueryTrace>;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    logger: Logger,
    opts: {path?: string; maxBytes: number; ttlSeconds: number}
  ) {
    this.durable = opts.path !== undefined;
    this.stream = new InMemoryStream<QueryTrace>(logger, 'QueryTraces', opts);
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation, operation);
    this.tail = result.catch(() => undefined);
    return result;
  }

  async init(): Promise<void> {
    await this.stream.init();
  }

  close(): void {
    this.stream.close();
  }

  put(input: QueryTraceInput): Promise<QueryTrace> {
    return this.serialize(() => this.replace(input));
  }

  private async replace(input: QueryTraceInput): Promise<QueryTrace> {
    if (await this.get(input.queryUid)) {
      await this.stream.delete((item) => item.data.queryUid === input.queryUid);
    }
    const trace: QueryTrace = {...input, storedAt: new Date().toISOString()};
    await this.stream.append(trace);
    this.stream.maintain();
    return trace;
  }

  async get(queryUid: string): Promise<QueryTrace | undefined> {
    const items = await this.stream.filter(
      (item) => item.data.queryUid === queryUid
    );
    return items.at(-1)?.data;
  }

  delete(queryUid: string): Promise<boolean> {
    return this.serialize(async () => {
      if (!(await this.get(queryUid))) return false;
      await this.stream.delete((item) => item.data.queryUid === queryUid);
      return true;
    });
  }

  async save(): Promise<void> {
    await this.stream.save();
  }

  cachedItemCount(): number {
    return this.stream.cachedItemCount();
  }
}
