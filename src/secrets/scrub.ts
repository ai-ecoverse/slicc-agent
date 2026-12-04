export type Scrubbable = string | Uint8Array;

export interface ScrubStream {
  push(chunk: Uint8Array): Promise<Uint8Array>;
  end(): Promise<Uint8Array>;
  drop(): void;
}

export type ScrubOptions = { signal?: AbortSignal };

export interface Scrub {
  texts<T extends Scrubbable>(texts: readonly T[], options?: ScrubOptions): Promise<T[]>;
  stream(): ScrubStream;
  ready?(): Promise<void>;
  readonly state?: { readonly value: { readonly version: number; readonly needed: boolean } };
}

const EMPTY = new Uint8Array();

export const IDENTITY: Scrub = {
  texts: async (texts) => [...texts],
  stream: () => ({ push: async (chunk) => chunk, end: async () => EMPTY, drop: () => undefined }),
};

let current: Scrub = IDENTITY;

export function scrubWith(next: Scrub): void {
  current = next;
}

export function scrubTexts<T extends Scrubbable>(
  texts: readonly T[],
  options?: ScrubOptions
): Promise<T[]> {
  if (!texts.length) return Promise.resolve([]);
  return options ? current.texts(texts, options) : current.texts(texts);
}

export async function scrubText(text: string, options?: ScrubOptions): Promise<string> {
  return (await scrubTexts([text], options))[0] as string;
}

export interface ScrubHold {
  ready(): Promise<void>;
  stamp(): string;
}

export function scrubHold(): ScrubHold {
  const scrub = current;
  return {
    ready: () => scrub.ready?.() ?? Promise.resolve(),
    stamp: () => {
      const state = scrub.state?.value;
      return state ? `${state.version}:${state.needed}` : '';
    },
  };
}

export const KEY_COLLISION = 'two keys scrub to the same name';

function strings(value: unknown, found: string[], keys: boolean): void {
  if (typeof value === 'string') found.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, found, keys);
  else if (value && typeof value === 'object')
    for (const [key, item] of Object.entries(value)) {
      if (keys) found.push(key);
      strings(item, found, keys);
    }
}

type Rebuild = { texts: readonly string[]; next: number; keys: boolean };

function rebuilt(value: unknown, at: Rebuild): unknown {
  if (typeof value === 'string') return at.texts[at.next++];
  if (Array.isArray(value)) return value.map((item) => rebuilt(item, at));
  if (!value || typeof value !== 'object') return value;
  const out = new Map<string, unknown>();
  for (const [key, item] of Object.entries(value)) {
    const name = at.keys ? (at.texts[at.next++] as string) : key;
    if (out.has(name)) throw new Error(KEY_COLLISION);
    out.set(name, rebuilt(item, at));
  }
  return Object.fromEntries(out);
}

export type ValuesOptions = ScrubOptions & { keys?: boolean };

export async function scrubValues<T>(value: T, options: ValuesOptions = {}): Promise<T> {
  const keys = options.keys === true;
  const found: string[] = [];
  strings(value, found, keys);
  const texts = await scrubTexts(found, options.signal ? { signal: options.signal } : undefined);
  return rebuilt(value, { texts, next: 0, keys }) as T;
}

export async function scrubItems<T extends { type: string; text?: string }>(
  items: readonly T[]
): Promise<T[]> {
  const scrubbed = await scrubTexts(items.map((item) => item.text ?? ''));
  return items.map((item, at) => (item.type === 'text' ? { ...item, text: scrubbed[at] } : item));
}

export async function scrubbedOutput(
  api: { output(text: string): unknown },
  text: string
): Promise<boolean> {
  try {
    api.output(await scrubText(text));
    return true;
  } catch {
    return false;
  }
}
