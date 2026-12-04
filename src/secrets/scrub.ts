export type Scrubbable = string | Uint8Array;

export interface ScrubStream {
  push(chunk: Uint8Array): Promise<Uint8Array>;
  end(): Promise<Uint8Array>;
  drop(): void;
}

export interface Scrub {
  texts<T extends Scrubbable>(texts: readonly T[]): Promise<T[]>;
  stream(): ScrubStream;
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

export function scrubTexts<T extends Scrubbable>(texts: readonly T[]): Promise<T[]> {
  return texts.length ? current.texts(texts) : Promise.resolve([]);
}

export async function scrubText(text: string): Promise<string> {
  return (await scrubTexts([text]))[0] as string;
}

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
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        const name = at.keys ? (at.texts[at.next++] as string) : key;
        return [name, rebuilt(item, at)];
      })
    );
  return value;
}

export async function scrubValues<T>(value: T, keys = false): Promise<T> {
  const found: string[] = [];
  strings(value, found, keys);
  return rebuilt(value, { texts: await scrubTexts(found), next: 0, keys }) as T;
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
