import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  QUERY_WATCH_SAFETY_INTERVAL_MS,
  queryWatchService,
} from '@/lib/services/query-watch';

vi.mock('@/lib/api/config', () => ({
  apiUrl: vi.fn((path: string) => `/tenant-a${path}`),
}));

const encoder = new TextEncoder();
const mockFetch = vi.fn();

function controlledStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  return {
    body,
    send: (block: string) => controller.enqueue(encoder.encode(block)),
    end: () => controller.close(),
  };
}

async function flush() {
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);
  }
}

describe('queryWatchService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    globalThis.fetch = mockFetch;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('opens the watch stream for the query in its namespace', () => {
    mockFetch.mockReturnValue(new Promise(() => {}));

    const signal = queryWatchService.open('team-a', 'q 1');

    expect(mockFetch).toHaveBeenCalledWith(
      '/tenant-a/api/v1/queries/q%201/watch?namespace=team-a',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    signal.close();
  });

  it('wakes a waiter as soon as the query changes', async () => {
    const stream = controlledStream();
    mockFetch.mockResolvedValue({ ok: true, body: stream.body });
    const signal = queryWatchService.open('ns', 'q');
    await flush();
    expect(signal.isLive()).toBe(true);

    const waited = signal.wait(1000);
    stream.send('event: status\ndata: {"name":"q"}\n\n');
    await flush();

    await expect(waited).resolves.toBe(true);
    signal.close();
  });

  it('remembers a change that arrived before anyone waited', async () => {
    const stream = controlledStream();
    mockFetch.mockResolvedValue({ ok: true, body: stream.body });
    const signal = queryWatchService.open('ns', 'q');
    await flush();

    stream.send('event: status\ndata: {}\n\n');
    await flush();

    await expect(signal.wait(1000)).resolves.toBe(true);
    signal.close();
  });

  it('ignores keepalive comments and waits for the safety interval while live', async () => {
    const stream = controlledStream();
    mockFetch.mockResolvedValue({ ok: true, body: stream.body });
    const signal = queryWatchService.open('ns', 'q');
    await flush();

    let settled: boolean | undefined;
    void signal.wait(1000).then(value => (settled = value));
    stream.send(': keepalive\n\n');
    await vi.advanceTimersByTimeAsync(1000);
    expect(settled).toBeUndefined();

    await vi.advanceTimersByTimeAsync(QUERY_WATCH_SAFETY_INTERVAL_MS);
    expect(settled).toBe(false);
    signal.close();
  });

  it('honours a shorter live timeout', async () => {
    const stream = controlledStream();
    mockFetch.mockResolvedValue({ ok: true, body: stream.body });
    const signal = queryWatchService.open('ns', 'q');
    await flush();

    const waited = signal.wait(500, 500);
    await vi.advanceTimersByTimeAsync(500);

    await expect(waited).resolves.toBe(false);
    signal.close();
  });

  it('falls back to the poll interval without waking when the stream cannot open', async () => {
    mockFetch.mockResolvedValue({ ok: false, status: 403, body: null });
    const signal = queryWatchService.open('ns', 'q');
    await flush();

    let settled: boolean | undefined;
    void signal.wait(1000).then(value => (settled = value));
    await vi.advanceTimersByTimeAsync(999);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);

    expect(settled).toBe(false);
    expect(signal.isLive()).toBe(false);
  });

  it('falls back to polling when the fetch fails', async () => {
    mockFetch.mockRejectedValue(new TypeError('network error'));
    const signal = queryWatchService.open('ns', 'q');
    await flush();

    const waited = signal.wait(1000);
    await vi.advanceTimersByTimeAsync(1000);

    await expect(waited).resolves.toBe(false);
  });

  it('wakes the waiter and stops being live once the final event arrives', async () => {
    const stream = controlledStream();
    mockFetch.mockResolvedValue({ ok: true, body: stream.body });
    const signal = queryWatchService.open('ns', 'q');
    await flush();

    const waited = signal.wait(1000);
    stream.send('event: final\ndata: {}\n\n');
    await flush();

    await expect(waited).resolves.toBe(true);
    expect(signal.isLive()).toBe(false);
  });

  it('wakes the waiter when a live stream drops, so the caller re-reads', async () => {
    const stream = controlledStream();
    mockFetch.mockResolvedValue({ ok: true, body: stream.body });
    const signal = queryWatchService.open('ns', 'q');
    await flush();

    const waited = signal.wait(1000);
    stream.end();
    await flush();

    await expect(waited).resolves.toBe(true);
    expect(signal.isLive()).toBe(false);
  });

  it('aborts the stream and releases the waiter on close', async () => {
    const stream = controlledStream();
    mockFetch.mockResolvedValue({ ok: true, body: stream.body });
    const signal = queryWatchService.open('ns', 'q');
    await flush();

    const waited = signal.wait(1000);
    signal.close();

    await expect(waited).resolves.toBe(true);
    const init = mockFetch.mock.calls[0][1] as RequestInit;
    expect(init.signal?.aborted).toBe(true);
  });
});
