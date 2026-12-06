const KEPT_MS = 600_000;
const KEPT = 512;
const TAG = /<untrusted-[0-9a-f]{32}>/g;
const marks = new Map<string, number>();
const refusals = new Map<string, number>();

function remember(into: Map<string, number>, key: string): void {
  const now = Date.now();
  for (const [kept, until] of into) if (until <= now) into.delete(kept);
  into.delete(key);
  into.set(key, now + KEPT_MS);
  while (into.size > KEPT) into.delete(into.keys().next().value as string);
}

const held = (from: Map<string, number>, key: string): boolean => (from.get(key) ?? 0) > Date.now();

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (!value || typeof value !== 'object') return value;
  const entries = Object.entries(value as Record<string, unknown>);
  return Object.fromEntries(
    entries.sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, item]) => [key, sorted(item)])
  );
}

async function digest(value: unknown): Promise<string | undefined> {
  try {
    const text = JSON.stringify(sorted(JSON.parse(JSON.stringify(value))));
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  } catch {
    return undefined;
  }
}

const tagsOf = (text: string): string[] => (text.match(TAG) ?? []).map((tag) => `tag:${tag}`);

async function keysOf(payload: unknown): Promise<string[]> {
  const key = await digest(payload);
  if (key === undefined) return [];
  const text = JSON.stringify(payload);
  return [`body:${key}`, `size:${text.length}`, ...tagsOf(text)];
}

export async function markStrict(payload: unknown): Promise<string[]> {
  const keys = await keysOf(payload);
  for (const key of keys) remember(marks, key);
  return keys;
}

export const anyStrict = (): boolean => marks.size > 0;

export function strictAsk() {
  const keys: string[] = [];
  return {
    onPayload: async (payload: unknown): Promise<undefined> => {
      keys.push(...(await markStrict(payload)));
      return undefined;
    },
    refused: (): boolean => keys.some((key) => held(refusals, key)),
  };
}

async function bodyKey(text: string): Promise<string | undefined> {
  if (!held(marks, `size:${text.length}`)) return undefined;
  try {
    return `body:${await digest(JSON.parse(text))}`;
  } catch {
    return undefined;
  }
}

export async function strictKeys(text: string): Promise<string[]> {
  if (!marks.size) return [];
  const tags = tagsOf(text).filter((key) => held(marks, key));
  const body = await bodyKey(text);
  return body !== undefined && held(marks, body) ? [body, ...tags] : tags;
}

export function refuseStrict(keys: readonly string[]): void {
  for (const key of keys) remember(refusals, key);
}
