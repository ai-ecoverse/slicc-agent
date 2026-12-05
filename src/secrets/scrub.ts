import { sleep } from '../clock.ts';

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
  ready?(signal?: AbortSignal): Promise<void>;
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

export const scrubbing = (): boolean => current !== IDENTITY;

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
  ready(signal?: AbortSignal): Promise<void>;
}

export function scrubHold(): ScrubHold {
  const scrub = current;
  return { ready: (signal) => scrub.ready?.(signal) ?? Promise.resolve() };
}

export async function retryWhenReady<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  let delay = 50;
  for (;;) {
    signal.throwIfAborted();
    try {
      await scrubHold().ready(signal);
      return await work();
    } catch {
      await sleep(delay, signal);
      delay = Math.min(delay * 2, 2000);
    }
  }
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

export type Collect = <T>(value: T, keys?: boolean) => () => T;

export async function scrubBatch<T>(
  plan: (collect: Collect) => () => T,
  options?: ScrubOptions
): Promise<T> {
  const input: string[] = [];
  const finish = plan((value, keys = false) => {
    const next = input.length;
    strings(value, input, keys);
    return () => rebuilt(value, { texts, next, keys }) as typeof value;
  });
  const texts = await scrubTexts(input, options);
  if (texts.length !== input.length || input.some((_, at) => typeof texts[at] !== 'string'))
    throw new Error('The vault returned an incomplete text display.');
  return finish();
}

export function scrubValues<T>(value: T, options: ValuesOptions = {}): Promise<T> {
  const { keys, ...given } = options;
  return scrubBatch((collect) => collect(value, keys), given);
}

export async function scrubItems<T extends { type: string; text?: string }>(
  items: readonly T[],
  options?: ScrubOptions
): Promise<T[]> {
  const scrubbed = await scrubTexts(
    items.map((item) => item.text ?? ''),
    options
  );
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
