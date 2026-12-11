import { cleanText, decodeEntities, stripTags } from './page.ts';

export interface OembedProvider {
  name: string;
  match: RegExp;
  endpoint: string;
  first: boolean;
}

export const OEMBED_PROVIDERS: readonly OembedProvider[] = [
  {
    name: 'YouTube',
    match:
      /^https?:\/\/(?:(?:www|m|music)\.)?(?:youtube\.com\/(?:watch\?|shorts\/|live\/|playlist\?|embed\/)|youtu\.be\/)/i,
    endpoint: 'https://www.youtube.com/oembed',
    first: true,
  },
  {
    name: 'Reddit',
    match: /^https?:\/\/(?:(?:www|old|new)\.)?reddit\.com\/r\/[^/]+\/comments\//i,
    endpoint: 'https://www.reddit.com/oembed',
    first: true,
  },
  {
    name: 'Vimeo',
    match: /^https?:\/\/(?:www\.|player\.)?vimeo\.com\/(?:video\/)?\d+/i,
    endpoint: 'https://vimeo.com/api/oembed.json',
    first: true,
  },
  {
    name: 'X',
    match: /^https?:\/\/(?:(?:www|mobile)\.)?(?:twitter|x)\.com\/\w+\/status(?:es)?\/\d+/i,
    endpoint: 'https://publish.twitter.com/oembed',
    first: false,
  },
  {
    name: 'Spotify',
    match: /^https?:\/\/open\.spotify\.com\/(?:track|album|playlist|episode|show|artist)\//i,
    endpoint: 'https://open.spotify.com/oembed',
    first: true,
  },
  {
    name: 'SoundCloud',
    match: /^https?:\/\/(?:www\.|m\.)?soundcloud\.com\/[^/]+\/[^/]+/i,
    endpoint: 'https://soundcloud.com/oembed',
    first: false,
  },
  {
    name: 'TikTok',
    match: /^https?:\/\/(?:www\.)?tiktok\.com\/@[^/]+\/video\/\d+/i,
    endpoint: 'https://www.tiktok.com/oembed',
    first: true,
  },
];

export function oembedProvider(url: string): OembedProvider | undefined {
  return OEMBED_PROVIDERS.find((provider) => provider.match.test(url));
}

export function oembedUrl(endpoint: string, pageUrl: string): string {
  const url = new URL(endpoint);
  url.searchParams.set('url', pageUrl);
  url.searchParams.set('format', 'json');
  if (url.hostname === 'publish.twitter.com') {
    url.searchParams.set('omit_script', '1');
    url.searchParams.set('hide_thread', '1');
    url.searchParams.set('dnt', 'true');
  }
  return url.toString();
}

export interface Oembed {
  title?: string;
  author?: string;
  provider?: string;
  thumbnail?: { url: string; width?: number; height?: number };
  text?: string;
  type?: string;
}

type Fields = { [key: string]: unknown };

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function size(value: unknown): number | undefined {
  const number = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(number) && number > 0 ? Math.round(number) : undefined;
}

export function embedText(html: string | undefined): string | undefined {
  const lower = html?.toLowerCase() ?? '';
  const open = lower.search(/<p[\s>]/);
  const start = open < 0 ? -1 : lower.indexOf('>', open);
  const end = start < 0 ? -1 : lower.indexOf('</p>', start);
  if (end < 0) return undefined;
  return cleanText(decodeEntities(stripTags((html as string).slice(start + 1, end))), 400);
}

function thumbnailOf(record: Fields, base: string): Oembed['thumbnail'] {
  const given = text(record.thumbnail_url);
  if (!given) return undefined;
  let url: URL;
  try {
    url = new URL(given, base);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
  const width = size(record.thumbnail_width);
  const height = size(record.thumbnail_height);
  return { url: url.toString(), ...(width ? { width } : {}), ...(height ? { height } : {}) };
}

export function parseOembed(json: unknown, base: string): Oembed | undefined {
  if (typeof json !== 'object' || json === null) return undefined;
  const record = json as Fields;
  const found: Oembed = {};
  const title = text(record.title);
  const author = text(record.author_name);
  const provider = text(record.provider_name);
  const thumbnail = thumbnailOf(record, base);
  const body = embedText(text(record.html));
  const type = text(record.type);
  if (title) found.title = title;
  if (author) found.author = author;
  if (provider) found.provider = provider;
  if (thumbnail) found.thumbnail = thumbnail;
  if (body) found.text = body;
  if (type) found.type = type;
  return found.title || found.text || found.thumbnail ? found : undefined;
}

const NPM_PACKAGE =
  /^https?:\/\/(?:www\.)?npmjs\.com\/package\/((?:@[\w.-]+\/)?[\w.-]+)(?:\/v\/([\w.+-]+))?\/?(?:[?#]|$)/i;

export interface NpmPackage {
  name: string;
  version?: string;
}

export function npmPackage(url: string): NpmPackage | undefined {
  const match = NPM_PACKAGE.exec(url);
  if (!match) return undefined;
  return { name: decodeURIComponent(match[1]), ...(match[2] ? { version: match[2] } : {}) };
}

export function npmRegistryUrl(pkg: NpmPackage): string {
  const name = pkg.name.split('/').map(encodeURIComponent).join('/').replace(/^%40/, '@');
  return `https://registry.npmjs.org/${name}/${encodeURIComponent(pkg.version ?? 'latest')}`;
}

export interface NpmData {
  name: string;
  version?: string;
  description?: string;
  author?: string;
}

export function parseNpm(json: unknown): NpmData | undefined {
  if (typeof json !== 'object' || json === null) return undefined;
  const record = json as Fields;
  const name = text(record.name);
  if (!name) return undefined;
  const given = record.author;
  const author =
    typeof given === 'string'
      ? given.slice(0, given.search(/[<(]|$/)).trim() || undefined
      : typeof given === 'object' && given !== null
        ? text((given as Fields).name)
        : undefined;
  const version = text(record.version);
  const description = text(record.description);
  return {
    name,
    ...(version ? { version } : {}),
    ...(description ? { description } : {}),
    ...(author ? { author } : {}),
  };
}
