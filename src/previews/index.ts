import type { Context } from '@earendil-works/chord/context';
import { type LinkPreview, linkCard } from './cards.ts';
import { canvasThumb, Net, type Thumb } from './net.ts';
import { linkKey, unfurlable } from './policy.ts';

export type { LinkPreview, PreviewKind } from './cards.ts';
export { canvasThumb, IMAGE_MAX, IMAGE_SHOWN, type Picture, type Thumb } from './net.ts';

export interface PreviewOptions {
  fetch: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  thumb?: Thumb;
  concurrent?: number;
}

export interface Previews {
  preview(url: string, context: Context): Promise<LinkPreview | null>;
}

export const PREVIEWS_KEPT = 500;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
export const KEPT_MS = 24 * HOUR;
export const RETRY_MS = 15 * MINUTE;
export const REFUSED_MS = 6 * HOUR;

interface Kept {
  at: number;
  ttl: number;
  value: LinkPreview | null;
}

class Slots {
  readonly #waiting: (() => void)[] = [];
  readonly #limit: number;
  #busy = 0;

  constructor(limit: number) {
    this.#limit = limit;
  }

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.#busy >= this.#limit)
      await new Promise<void>((resolve) => this.#waiting.push(resolve));
    this.#busy += 1;
    try {
      return await work();
    } finally {
      this.#busy -= 1;
      this.#waiting.shift()?.();
    }
  }
}

export function createPreviews(options: PreviewOptions): Previews {
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 8000;
  const net = new Net(options.fetch, options.thumb ?? canvasThumb);
  const slots = new Slots(options.concurrent ?? 4);
  const kept = new Map<string, Kept>();
  const running = new Map<string, Promise<LinkPreview | null>>();
  const keep = (key: string, value: LinkPreview | null, ttl: number) => {
    kept.delete(key);
    kept.set(key, { at: now(), ttl, value });
    while (kept.size > PREVIEWS_KEPT) kept.delete(kept.keys().next().value as string);
    return value;
  };
  const fresh = (url: string, key: string) =>
    slots
      .run(() => linkCard(net, url, AbortSignal.timeout(timeoutMs)))
      .then(
        (value) => keep(key, value, value ? KEPT_MS : REFUSED_MS),
        () => keep(key, null, RETRY_MS)
      )
      .finally(() => running.delete(key));
  return {
    preview(href) {
      const allowed = unfurlable(href);
      if (!allowed) return Promise.resolve(null);
      const key = linkKey(allowed.url);
      const known = kept.get(key);
      if (known && now() - known.at < known.ttl) return Promise.resolve(known.value);
      const work = running.get(key) ?? fresh(allowed.url, key);
      running.set(key, work);
      return work;
    },
  };
}
