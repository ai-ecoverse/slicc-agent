import {
  compact,
  dataUrl,
  drop,
  HTML_MAX,
  IMAGE_MAX,
  IMAGE_SHOWN,
  IMAGE_WIDTH,
  lengthOf,
  type Net,
  type PreviewImage,
  read,
  typeOf,
} from './net.ts';
import {
  cleanText,
  DESCRIPTION_MAX,
  decodeHtml,
  type PageMeta,
  parsePage,
  TITLE_MAX,
} from './page.ts';
import { unfurlable } from './policy.ts';
import {
  npmPackage,
  npmRegistryUrl,
  type Oembed,
  type OembedProvider,
  oembedProvider,
  oembedUrl,
  parseNpm,
  parseOembed,
} from './providers.ts';

export type PreviewKind =
  | 'page'
  | 'article'
  | 'video'
  | 'post'
  | 'image'
  | 'file'
  | 'package'
  | 'repository';

export interface LinkPreview {
  url: string;
  title: string;
  description?: string;
  site?: string;
  kind?: PreviewKind;
  image?: PreviewImage;
  large?: boolean;
  favicon?: string;
  author?: string;
  published?: string;
  size?: number;
  mediaType?: string;
  detail?: string;
}

export class Transient extends Error {}

const HTML_ACCEPT = 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5';
const HEAD_END = /<\/head\s*>|<body[\s>]/i;
const LOGIN_TITLE =
  /^(sign[ -]?in|log[ -]?in|login|sign up|access denied|just a moment|attention required|are you a robot)/i;
const LOGIN_PATH = /\/(login|signin|sign-in|sso|auth|oauth2?|authorize|session|accounts?)(\/|$)/;
const NPM_ICON = 'https://static-production.npmjs.com/b0f1a8318363185cc2ea6a40ac23eeb2.png';

function fileName(url: string): string {
  const parsed = new URL(url);
  const last = parsed.pathname.split('/').filter(Boolean).pop() ?? '';
  try {
    return decodeURIComponent(last) || parsed.hostname;
  } catch {
    return last;
  }
}

function html(type: string): boolean {
  return type === 'text/html' || type === 'application/xhtml+xml' || type === '';
}

function kindOf(meta: PageMeta): PreviewKind {
  const type = meta.type ?? '';
  if (type.startsWith('video')) return 'video';
  if (type.startsWith('article')) return 'article';
  if (/^https?:\/\/(?:www\.)?github\.com\/[^/]+\/[^/]+\/?$/i.test(meta.url)) return 'repository';
  return 'page';
}

function walled(requested: string, response: Response, title: string | undefined): boolean {
  if (title && LOGIN_TITLE.test(title)) return true;
  if (!response.redirected) return false;
  const from = new URL(requested);
  const to = new URL(response.url);
  const path = to.pathname.toLowerCase();
  const login = LOGIN_PATH.test(path) || to.hostname.startsWith('accounts.');
  return login && (to.hostname !== from.hostname || path !== from.pathname.toLowerCase());
}

function large(card: string | undefined, shown: PreviewImage | undefined): boolean {
  if (!shown) return false;
  if (card === 'summary_large_image' || card === 'player') return true;
  if (card === 'summary') return false;
  const { width, height } = shown;
  return !width || !height || (width >= 400 && width / height >= 1.3);
}

const favicon = (url: string) => new URL('/favicon.ico', url).toString();

function embedKind(data: Oembed, provider: string): PreviewKind {
  if (data.type === 'video') return 'video';
  return provider === 'X' || provider === 'Reddit' ? 'post' : 'page';
}

export async function oembed(net: Net, endpoint: string, page: string, signal: AbortSignal) {
  return parseOembed(await net.json(oembedUrl(endpoint, page), signal), endpoint);
}

export async function fromOembed(
  net: Net,
  url: string,
  data: Oembed,
  provider: string,
  signal: AbortSignal
): Promise<LinkPreview> {
  const title =
    cleanText(data.title, TITLE_MAX) ?? cleanText(data.text, TITLE_MAX) ?? fileName(url);
  const [shown, icon] = await Promise.all([
    net.image(data.thumbnail?.url, undefined, signal),
    net.icon(favicon(url), signal),
  ]);
  return compact({
    url,
    title,
    description: data.title ? cleanText(data.text, DESCRIPTION_MAX) : undefined,
    site: cleanText(data.provider, 80) ?? provider,
    author: cleanText(data.author, 120),
    kind: embedKind(data, provider),
    image: shown,
    large: !!shown,
    favicon: icon,
  });
}

export async function npmCard(net: Net, url: string, signal: AbortSignal) {
  const pkg = npmPackage(url);
  if (!pkg) return undefined;
  const data = parseNpm(await net.json(npmRegistryUrl(pkg), signal));
  if (!data) return undefined;
  return compact({
    url,
    title: data.name,
    description: cleanText(data.description, DESCRIPTION_MAX),
    site: 'npm',
    kind: 'package' as const,
    author: cleanText(data.author, 120),
    favicon: await net.icon(NPM_ICON, signal),
    detail: data.version ? `v${data.version}` : undefined,
  });
}

async function fileCard(
  net: Net,
  url: string,
  response: Response,
  type: string,
  signal: AbortSignal
): Promise<LinkPreview> {
  const picture = type.startsWith('image/');
  if (!picture) drop(response.body?.cancel());
  const fitted = picture
    ? await net.fitted(await read(response, IMAGE_MAX), IMAGE_SHOWN, IMAGE_WIDTH)
    : undefined;
  const shown =
    fitted && compact({ src: dataUrl(fitted), width: fitted.width, height: fitted.height });
  return compact({
    url,
    title: fileName(url),
    kind: (picture ? 'image' : 'file') as PreviewKind,
    image: shown,
    large: !!shown,
    size: lengthOf(response),
    mediaType: type,
    favicon: await net.icon(favicon(url), signal),
  });
}

async function refused(
  net: Net,
  url: string,
  response: Response,
  provider: OembedProvider | undefined,
  signal: AbortSignal
): Promise<LinkPreview | null> {
  drop(response.body?.cancel());
  const data = provider && !provider.first && (await oembed(net, provider.endpoint, url, signal));
  if (data) return fromOembed(net, url, data, provider.name, signal);
  if (response.status === 429 || response.status >= 500) throw new Transient();
  return null;
}

async function extraOf(
  net: Net,
  url: string,
  meta: PageMeta,
  provider: OembedProvider | undefined,
  signal: AbortSignal
): Promise<Oembed | undefined> {
  if (meta.image && meta.description) return undefined;
  if (meta.oembed && unfurlable(meta.oembed))
    return parseOembed(await net.json(meta.oembed, signal), meta.oembed);
  if (provider && !provider.first) return oembed(net, provider.endpoint, url, signal);
  return undefined;
}

async function pageCard(
  net: Net,
  url: string,
  response: Response,
  provider: OembedProvider | undefined,
  signal: AbortSignal
): Promise<LinkPreview | null> {
  const bytes = (await read(response, HTML_MAX, (chunk) => HEAD_END.test(chunk))) as Uint8Array;
  const meta = parsePage(
    decodeHtml(bytes, response.headers.get('content-type') ?? ''),
    response.url || url
  );
  if (walled(url, response, meta.title)) return null;
  const extra = await extraOf(net, url, meta, provider, signal);
  const title = meta.title ?? cleanText(extra?.title, TITLE_MAX);
  if (!title) return null;
  const [shown, icon] = await Promise.all([
    net.image(meta.image?.url ?? extra?.thumbnail?.url, meta.image?.alt, signal),
    net.icon(meta.favicon, signal),
  ]);
  return compact({
    url: meta.url,
    title,
    description: meta.description ?? cleanText(extra?.text, DESCRIPTION_MAX),
    site: meta.site ?? cleanText(extra?.provider, 80),
    author: meta.author ?? cleanText(extra?.author, 120),
    kind: provider?.name === 'X' ? 'post' : kindOf(meta),
    image: shown,
    large: large(meta.image ? meta.card : 'summary_large_image', shown),
    favicon: icon,
    published: meta.published,
  });
}

export async function linkCard(
  net: Net,
  url: string,
  signal: AbortSignal
): Promise<LinkPreview | null> {
  const packaged = await npmCard(net, url, signal);
  if (packaged) return packaged;
  const provider = oembedProvider(url);
  const first = provider?.first && (await oembed(net, provider.endpoint, url, signal));
  if (first) return fromOembed(net, url, first, provider.name, signal);
  const response = await net.get(url, HTML_ACCEPT, signal);
  const final = net.reached(url, response);
  if (!final) {
    drop(response.body?.cancel());
    return null;
  }
  if (!response.ok) return refused(net, url, response, provider, signal);
  const type = typeOf(response);
  if (type.startsWith('image/') || type === 'application/pdf')
    return fileCard(net, final, response, type, signal);
  if (html(type)) return pageCard(net, url, response, provider, signal);
  drop(response.body?.cancel());
  return null;
}
