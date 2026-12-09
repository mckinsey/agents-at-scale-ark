import { apiUrl } from '@/lib/api/config';

export const QUERY_WATCH_SAFETY_INTERVAL_MS = 15_000;

export interface QueryChangeSignal {
  wait(fallbackMs: number, liveMs?: number): Promise<boolean>;
  isLive(): boolean;
  close(): void;
}

function eventName(block: string): string | undefined {
  return block
    .split('\n')
    .find(line => line.startsWith('event:'))
    ?.slice('event:'.length)
    .trim();
}

function openQueryChangeSignal(
  namespace: string,
  queryName: string,
): QueryChangeSignal {
  const controller = new AbortController();
  let live = false;
  let changed = false;
  let wake: (() => void) | undefined;

  const notify = () => {
    changed = true;
    wake?.();
  };

  const follow = async (response: Response) => {
    const reader = response.body?.getReader();
    if (!reader) return;
    live = true;
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split('\n\n');
        buffer = blocks.pop() ?? '';
        for (const block of blocks) {
          const event = eventName(block);
          if (event === 'status' || event === 'final') notify();
          if (event === 'final' || event === 'error') return;
        }
      }
    } finally {
      live = false;
      notify();
      await reader.cancel().catch(() => {});
    }
  };

  const run = async () => {
    try {
      const response = await fetch(
        apiUrl(
          `/api/v1/queries/${encodeURIComponent(queryName)}/watch?namespace=${encodeURIComponent(namespace)}`,
        ),
        { signal: controller.signal },
      );
      if (response?.ok) {
        await follow(response);
      }
    } catch {
      // Watching is an optimisation over polling; callers keep polling at
      // their fallback interval whenever the stream is not live.
    }
  };

  void run();

  return {
    wait(
      fallbackMs: number,
      liveMs: number = QUERY_WATCH_SAFETY_INTERVAL_MS,
    ): Promise<boolean> {
      if (changed) {
        changed = false;
        return Promise.resolve(true);
      }
      const timeoutMs = live ? liveMs : fallbackMs;
      return new Promise(resolve => {
        const timer = setTimeout(() => {
          wake = undefined;
          resolve(false);
        }, timeoutMs);
        wake = () => {
          clearTimeout(timer);
          wake = undefined;
          changed = false;
          resolve(true);
        };
      });
    },
    isLive: () => live,
    close() {
      controller.abort();
      wake?.();
    },
  };
}

export const queryWatchService = {
  /**
   * Follow a query's changes through `GET /v1/queries/{name}/watch`. `wait`
   * resolves as soon as the query changes, so callers re-read it only when
   * something happened. While the stream is not live (connecting, failed, or
   * ended), `wait` falls back to the caller's poll interval; while it is live,
   * it gives up after `liveMs` (QUERY_WATCH_SAFETY_INTERVAL_MS by default) so a
   * stalled stream still leads to a re-read.
   */
  open(namespace: string, queryName: string): QueryChangeSignal {
    return openQueryChangeSignal(namespace, queryName);
  },
};
