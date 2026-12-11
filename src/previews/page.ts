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
  return text.replace(/&(#x[0-9a-f]{1,8}|#\d{1,8}|[a-z]{1,32});/gi, (whole, entity: string) => {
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

export function stripTags(html: string): string {
  let out = '';
  let at = 0;
  for (;;) {
    const open = html.indexOf('<', at);
    if (open < 0) return out + html.slice(at);
    out += html.slice(at, open);
    const close = html.indexOf('>', open + 1);
    if (close < 0) return out;
    out += html.slice(open + 1, open + 3).toLowerCase() === 'br' ? ' ' : '';
    at = close + 1;
  }
}

const RAW = new Set(['script', 'style', 'noscript', 'template', 'svg', 'textarea', 'title']);
const ATTRIBUTES_MAX = 16_384;

export interface Head {
  metas: Map<string, string>;
  links: Map<string, string>[];
  title?: string;
}

function tagEnd(html: string, from: number): number {
  let quote = '';
  for (let at = from; at < html.length; at++) {
    const char = html[at];
    if (quote) {
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '>') return at;
  }
  return -1;
}

const NAME = /[a-z][a-z0-9-]*/y;

function nameAt(lower: string, at: number): string | undefined {
  NAME.lastIndex = at;
  return NAME.exec(lower)?.[0];
}

function keep(head: Head, name: string, source: string): void {
  const found = attributes(source.slice(0, ATTRIBUTES_MAX));
  if (name === 'link') {
    head.links.push(found);
    return;
  }
  const key = (
    found.get('property') ??
    found.get('name') ??
    found.get('itemprop') ??
    ''
  ).toLowerCase();
  const content = found.get('content');
  if (key && content !== undefined && !head.metas.has(key)) head.metas.set(key, content);
}

const STOP = -1;

function element(html: string, lower: string, open: number, head: Head): number {
  const closing = lower[open + 1] === '/';
  const name = nameAt(lower, open + (closing ? 2 : 1));
  if (!name) return open + 1;
  const end = tagEnd(html, open + 1);
  if (end < 0 || name === 'body' || (closing && name === 'head')) return STOP;
  if (closing) return end + 1;
  if (name === 'meta' || name === 'link') keep(head, name, html.slice(open + 1 + name.length, end));
  if (!RAW.has(name)) return end + 1;
  const close = lower.indexOf(`</${name}`, end + 1);
  if (close < 0) return STOP;
  if (name === 'title') head.title ??= decodeEntities(html.slice(end + 1, close));
  return close;
}

export function scanHead(html: string): Head {
  const lower = html.toLowerCase();
  const head: Head = { metas: new Map(), links: [] };
  let at = 0;
  while (at !== STOP) {
    const open = lower.indexOf('<', at);
    if (open < 0) break;
    const comment = lower.startsWith('<!--', open);
    const close = comment ? lower.indexOf('-->', open + 4) : 0;
    at = comment ? (close < 0 ? STOP : close + 3) : element(html, lower, open, head);
  }
  return head;
}

type Meta = (...names: string[]) => string | undefined;

function tags(html: string): { meta: Meta; links: Map<string, string>[]; titled?: string } {
  const { metas, links, title } = scanHead(html);
  const meta: Meta = (...names) =>
    names.map((name) => metas.get(name)).find((value) => value?.trim());
  return { meta, links, titled: title };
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

function textsOf(meta: Meta, titled: string | undefined) {
  const title = cleanText(meta('og:title', 'twitter:title') ?? titled, TITLE_MAX);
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
  const { meta, links, titled } = tags(html);
  const canonical = absolute(meta('og:url'), pageUrl);
  return compactMeta({
    url: canonical && sameSite(canonical, pageUrl) ? canonical : pageUrl,
    favicon: icon(links, pageUrl),
    ...textsOf(meta, titled),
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
  return (
    /<meta[^>]{0,512}?charset\s{0,8}=\s{0,8}["']?\s{0,8}([\w-]{1,40})/i.exec(sniffed)?.[1] ??
    'utf-8'
  ).toLowerCase();
}

export function decodeHtml(bytes: Uint8Array, contentType: string): string {
  try {
    return new TextDecoder(charsetOf(contentType, bytes)).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes);
  }
}
