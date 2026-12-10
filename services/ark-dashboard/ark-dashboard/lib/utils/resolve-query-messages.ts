import type { QueryMessage } from '@/lib/services/queries';

function parseRaw(raw: string | undefined): QueryMessage[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as QueryMessage[]) : undefined;
  } catch {
    return undefined;
  }
}

export function resolveQueryMessages(
  fetched: QueryMessage[],
  raw: string | undefined,
): QueryMessage[] | undefined {
  const parsedRaw = parseRaw(raw);
  const rawLength = parsedRaw?.length ?? 0;
  if (fetched.length > 0 && fetched.length >= rawLength) return fetched;
  return parsedRaw;
}
