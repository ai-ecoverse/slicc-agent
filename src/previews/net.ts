import { base64, mimeOf } from '../images/fit.ts';
import { unfurlable } from './policy.ts';

export interface PreviewImage {
  src: string;
  width?: number;
  height?: number;
  alt?: string;
}

export interface Picture {
  bytes: Uint8Array;
  mimeType: string;
  width?: number;
  height?: number;
}

export type Thumb = (picture: Picture, maxWidth: number) => Promise<Picture>;

export const USER_AGENT =
  'Mozilla/5.0 (compatible; slicc-previews/1; +https://github.com/ai-ecoverse/slicc-agent)';
export const IMAGE_WIDTH = 720;
export const IMAGE_SHOWN = 400_000;
export const ICON_SHOWN = 64_000;
export const HTML_MAX = 1_500_000;
export const JSON_MAX = 512_000;
export const IMAGE_MAX = 5_000_000;

const ICO = [0x00, 0x00, 0x01, 0x00];
const IMAGE_ACCEPT = 'image/avif,image/webp,image/png,image/*;q=0.8';

export function raster(bytes: Uint8Array): string | undefined {
  if (ICO.every((byte, index) => bytes[index] === byte)) return 'image/x-icon';
  return mimeOf(bytes);
}

export function drop(cancelled: Promise<void> | undefined): void {
  cancelled?.catch(() => undefined);
}

type Canvas = new (
  width: number,
  height: number
) => {
  getContext(
    kind: '2d'
  ): { drawImage(source: unknown, x: number, y: number, w: number, h: number): void } | null;
  convertToBlob(options: { type: string; quality?: number }): Promise<Blob>;
};

type Bitmaps = (blob: Blob) => Promise<{ width: number; height: number; close(): void }>;

export const canvasThumb: Thumb = async (picture, maxWidth) => {
  const scope = globalThis as unknown as { createImageBitmap?: Bitmaps; OffscreenCanvas?: Canvas };
  if (!scope.createImageBitmap || !scope.OffscreenCanvas) return picture;
  const bitmap = await scope.createImageBitmap(
    new Blob([picture.bytes as BlobPart], { type: picture.mimeType })
  );
  const { width: wide, height: high } = bitmap;
  if (wide <= maxWidth && picture.bytes.length <= IMAGE_SHOWN) {
    bitmap.close();
    return { ...picture, width: wide, height: high };
  }
  const scale = Math.min(1, maxWidth / wide);
  const width = Math.max(1, Math.round(wide * scale));
  const height = Math.max(1, Math.round(high * scale));
  const canvas = new scope.OffscreenCanvas(width, height);
  canvas.getContext('2d')?.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 });
  return { bytes: new Uint8Array(await blob.arrayBuffer()), mimeType: blob.type, width, height };
};

function joined(chunks: Uint8Array[], total: number): Uint8Array {
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return bytes;
}

export async function read(
  response: Response,
  max: number,
  enough?: (chunk: string) => boolean
): Promise<Uint8Array | null> {
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const latin1 = new TextDecoder('latin1');
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const room = max - total;
    if (value.length > room) {
      drop(reader.cancel());
      if (!enough) return null;
      chunks.push(value.subarray(0, room));
      return joined(chunks, max);
    }
    chunks.push(value);
    total += value.length;
    if (enough?.(latin1.decode(value))) {
      drop(reader.cancel());
      break;
    }
  }
  return joined(chunks, total);
}

export function typeOf(response: Response): string {
  return (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
}

export function lengthOf(response: Response): number | undefined {
  const length = Number(response.headers.get('content-length'));
  return Number.isSafeInteger(length) && length > 0 ? length : undefined;
}

export function compact<T extends object>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined && item !== '')
  ) as T;
}

export const dataUrl = (shown: Picture): string =>
  `data:${shown.mimeType};base64,${base64(shown.bytes)}`;

export class Net {
  readonly #fetch: typeof fetch;
  readonly thumb: Thumb;

  constructor(fetcher: typeof fetch, thumb: Thumb) {
    this.#fetch = fetcher;
    this.thumb = thumb;
  }

  get(url: string, accept: string, signal: AbortSignal): Promise<Response> {
    return this.#fetch(url, {
      headers: { accept, 'user-agent': USER_AGENT },
      credentials: 'omit',
      redirect: 'follow',
      referrerPolicy: 'no-referrer',
      signal,
    });
  }

  reached(requested: string, response: Response): string | undefined {
    const final = response.url || requested;
    return final === requested || unfurlable(final) ? final : undefined;
  }

  async usable(url: string, response: Response): Promise<boolean> {
    if (response.ok && this.reached(url, response)) return true;
    drop(response.body?.cancel());
    return false;
  }

  async json(url: string, signal: AbortSignal): Promise<unknown> {
    try {
      const response = await this.get(url, 'application/json', signal);
      if (!(await this.usable(url, response))) return undefined;
      const bytes = await read(response, JSON_MAX);
      return bytes ? JSON.parse(new TextDecoder().decode(bytes)) : undefined;
    } catch {
      return undefined;
    }
  }

  async fitted(bytes: Uint8Array | null, max: number, width?: number) {
    const mimeType = bytes ? raster(bytes) : undefined;
    if (!bytes || !mimeType) return undefined;
    const shown = width ? await this.thumb({ bytes, mimeType }, width) : { bytes, mimeType };
    return shown.bytes.length <= max ? shown : undefined;
  }

  async picture(
    url: string | undefined,
    max: number,
    width: number | undefined,
    signal: AbortSignal
  ) {
    if (!url || !unfurlable(url)) return undefined;
    try {
      const response = await this.get(url, IMAGE_ACCEPT, signal);
      if (!(await this.usable(url, response))) return undefined;
      return await this.fitted(await read(response, IMAGE_MAX), max, width);
    } catch {
      return undefined;
    }
  }

  async icon(url: string | undefined, signal: AbortSignal): Promise<string | undefined> {
    const shown = await this.picture(url, ICON_SHOWN, undefined, signal);
    return shown && dataUrl(shown);
  }

  async image(
    url: string | undefined,
    alt: string | undefined,
    signal: AbortSignal
  ): Promise<PreviewImage | undefined> {
    const shown = await this.picture(url, IMAGE_SHOWN, IMAGE_WIDTH, signal);
    if (!shown) return undefined;
    return compact({ src: dataUrl(shown), width: shown.width, height: shown.height, alt });
  }
}
