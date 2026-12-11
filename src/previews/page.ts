export interface PageImage {
  url: string;
  width?: number;
  height?: number;
  alt?: string;
}

export interface PageMeta {
  url: string;
  title?: string;
  description?: string;
  site?: string;
  image?: PageImage;
  card?: string;
  favicon: string;
  author?: string;
  published?: string;
  type?: string;
  oembed?: string;
}

export const TITLE_MAX = 200;
export const DESCRIPTION_MAX = 400;

const named: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  middot: '·',
  laquo: '«',
  raquo: '»',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  copy: '©',
  reg: '®',
  trade: '™',
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, entity: string) => {
    const lower = entity.toLowerCase();
    const code = lower.startsWith('#x')
      ? Number.parseInt(lower.slice(2), 16)
      : lower.startsWith('#')
        ? Number.parseInt(lower.slice(1), 10)
        : undefined;
    if (code === undefined) return named[lower] ?? whole;
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

export function cleanText(value: string | undefined | null, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return undefined;
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.;:–—-]+$/u, '')}…`;
}

export function absolute(value: string | undefined, base: string): string | undefined {
  if (!value?.trim()) return undefined;
  try {
    const url = new URL(value.trim(), base);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

function dimension(value: string | undefined): number | undefined {
  const number = Number.parseInt(value ?? '', 10);
  return number > 0 && number < 100_000 ? number : undefined;
}

const attribute = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

function attributes(source: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const match of source.matchAll(attribute)) {
    const name = match[1].toLowerCase();
    if (!found.has(name)) found.set(name, decodeEntities(match[2] ?? match[3] ?? match[4] ?? ''));
  }
  return found;
}

function siteOf(url: string): string {
  return new URL(url).hostname.replace(/^www\./, '');
}

function sameSite(one: string, other: string): boolean {
  const left = siteOf(one);
  const right = siteOf(other);
  return left === right || left.endsWith(`.${right}`) || right.endsWith(`.${left}`);
}

function icon(links: Map<string, string>[], base: string): string {
  const ranked = links.flatMap((link) => {
    const rel = (link.get('rel') ?? '').toLowerCase().split(/\s+/);
    const href = link.get('href');
    if (!href || rel.includes('mask-icon')) return [];
    const kind = rel.includes('icon')
      ? 3
      : rel.some((item) => item.startsWith('apple-touch-icon'))
        ? 1
        : -1;
    if (kind < 0 || /\.svg(\?|$)/i.test(href)) return [];
    const size = Number.parseInt((link.get('sizes') ?? '').split('x')[0], 10);
    return [{ href, score: kind + (size >= 32 && size <= 256 ? 1 : 0) }];
  });
  ranked.sort((one, other) => other.score - one.score);
  for (const { href } of ranked) {
    const url = absolute(href, base);
    if (url) return url;
  }
  return new URL('/favicon.ico', base).toString();
}

export function headOf(html: string): string {
  const stripped = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1\s*>/gi, '');
  const end = stripped.search(/<\/head\s*>|<body[\s>]/i);
  return end < 0 ? stripped : stripped.slice(0, end);
}

type Meta = (...names: string[]) => string | undefined;

function tags(head: string): { meta: Meta; links: Map<string, string>[] } {
  const metas = new Map<string, string>();
  const links: Map<string, string>[] = [];
  for (const match of head.matchAll(/<(meta|link)\b([^>]*)>/gi)) {
    const found = attributes(match[2]);
    if (match[1].toLowerCase() === 'link') {
      links.push(found);
      continue;
    }
    const key = found.get('property') ?? found.get('name') ?? found.get('itemprop') ?? '';
    const content = found.get('content');
    const name = key.toLowerCase();
    if (name && content !== undefined && !metas.has(name)) metas.set(name, content);
  }
  const meta: Meta = (...names) =>
    names.map((name) => metas.get(name)).find((value) => value?.trim());
  return { meta, links };
}

function imageOf(meta: Meta, pageUrl: string): PageImage | undefined {
  const url = absolute(
    meta('og:image:secure_url', 'og:image', 'og:image:url', 'twitter:image', 'twitter:image:src'),
    pageUrl
  );
  if (!url) return undefined;
  const width = dimension(meta('og:image:width'));
  const height = dimension(meta('og:image:height'));
  const alt = cleanText(meta('og:image:alt', 'twitter:image:alt'), 200);
  return {
    url,
    ...(width ? { width } : {}),
    ...(height ? { height } : {}),
    ...(alt ? { alt } : {}),
  };
}

function oembedOf(links: Map<string, string>[], pageUrl: string): string | undefined {
  const found = links.find(
    (link) =>
      (link.get('rel') ?? '').toLowerCase() === 'alternate' &&
      (link.get('type') ?? '').toLowerCase() === 'application/json+oembed'
  );
  return absolute(found?.get('href'), pageUrl);
}

function textsOf(meta: Meta, head: string) {
  const titleTag = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(head)?.[1];
  const title = cleanText(
    meta('og:title', 'twitter:title') ?? (titleTag && decodeEntities(titleTag)),
    TITLE_MAX
  );
  const described = cleanText(
    meta('og:description', 'twitter:description', 'description'),
    DESCRIPTION_MAX
  );
  const same = described?.toLowerCase() === title?.toLowerCase();
  return { title, description: same ? undefined : described };
}

function datedOf(meta: Meta): string | undefined {
  const published = meta('article:published_time', 'og:published_time', 'date');
  const at = published ? Date.parse(published) : Number.NaN;
  return Number.isNaN(at) ? undefined : new Date(at).toISOString();
}

function authorOf(meta: Meta): string | undefined {
  const author = cleanText(meta('author', 'article:author', 'twitter:creator'), 120);
  return author && !/^https?:\/\//.test(author) ? author : undefined;
}

export function parsePage(html: string, pageUrl: string): PageMeta {
  const head = headOf(html);
  const { meta, links } = tags(head);
  const canonical = absolute(meta('og:url'), pageUrl);
  return compactMeta({
    url: canonical && sameSite(canonical, pageUrl) ? canonical : pageUrl,
    favicon: icon(links, pageUrl),
    ...textsOf(meta, head),
    site: cleanText(meta('og:site_name', 'application-name'), 80),
    image: imageOf(meta, pageUrl),
    card: cleanText(meta('twitter:card'), 40)?.toLowerCase(),
    author: authorOf(meta),
    published: datedOf(meta),
    type: cleanText(meta('og:type'), 40)?.toLowerCase(),
    oembed: oembedOf(links, pageUrl),
  });
}

function compactMeta(meta: PageMeta): PageMeta {
  return Object.fromEntries(
    Object.entries(meta).filter(([, value]) => value !== undefined)
  ) as unknown as PageMeta;
}

export function charsetOf(contentType: string, head: Uint8Array): string {
  const header = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)?.[1];
  if (header) return header.toLowerCase();
  const sniffed = new TextDecoder('latin1').decode(head.subarray(0, 4096));
  return (/<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i.exec(sniffed)?.[1] ?? 'utf-8').toLowerCase();
}

export function decodeHtml(bytes: Uint8Array, contentType: string): string {
  try {
    return new TextDecoder(charsetOf(contentType, bytes)).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}
