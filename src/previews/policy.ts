export interface Unfurlable {
  url: string;
  key: string;
  host: string;
}

const ports = new Set([80, 443, 8080, 8443]);

const lan = ['localhost', 'local', 'internal', 'intranet', 'lan', 'home', 'corp', 'localdomain'];

const reserved = [
  'test',
  'example',
  'invalid',
  'onion',
  'arpa',
  'example.com',
  'example.net',
  'example.org',
];

const walled = [
  'slack.com',
  'slack-edge.com',
  'atlassian.net',
  'jira.com',
  'teams.microsoft.com',
  'teams.live.com',
  'sharepoint.com',
  'onedrive.live.com',
  'outlook.office.com',
  'outlook.office365.com',
  'outlook.live.com',
  'mail.google.com',
  'calendar.google.com',
  'meet.google.com',
  'chat.google.com',
  'console.cloud.google.com',
  'console.aws.amazon.com',
  'portal.azure.com',
  'app.datadoghq.com',
  'zoom.us',
  'app.box.com',
  'figma.com',
  'miro.com',
  'amazon.com',
  'amazon.de',
  'amazon.co.uk',
  'amazon.fr',
  'amazon.co.jp',
];

const signIns = new Set([
  'login',
  'logout',
  'signin',
  'sign-in',
  'signout',
  'sign-out',
  'signup',
  'sign-up',
  'oauth',
  'oauth2',
  'authorize',
  'sso',
  'saml',
  'saml2',
  'callback',
  'adminconsent',
  'consent',
  'magic-link',
  'reset-password',
  'verify-email',
]);

const secrets = new Set([
  'token',
  'access_token',
  'id_token',
  'refresh_token',
  'auth',
  'authorization',
  'client_secret',
  'password',
  'passwd',
  'pwd',
  'secret',
  'sig',
  'signature',
  'x-amz-signature',
  'x-amz-credential',
  'x-amz-security-token',
  'x-goog-signature',
  'x-goog-credential',
  'apikey',
  'api_key',
  'api-key',
  'key',
  'code',
  'otp',
  'session',
  'sessionid',
  'jwt',
]);

const tracking =
  /^(utm_[a-z]+|fbclid|gclid|dclid|msclkid|mc_[a-z]+|igshid|ref_src|ref_url|s_cid|_hsenc|_hsmi)$/i;

function under(host: string, suffix: string): boolean {
  return host === suffix || host.endsWith(`.${suffix}`);
}

function ipv4(address: string): number[] | null {
  return /^\d+\.\d+\.\d+\.\d+$/.test(address) ? address.split('.').map(Number) : null;
}

function publicV4([a, b, c]: number[]): boolean {
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 88 && c === 99) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  );
}

function ipv6(host: string): number[] | null {
  if (!host.startsWith('[')) return null;
  const [left, right = ''] = host.slice(1, -1).split('::');
  const head = left ? left.split(':') : [];
  const tail = right ? right.split(':') : [];
  const groups = [...head, ...Array<string>(8 - head.length - tail.length).fill('0'), ...tail];
  return groups.map((group) => Number.parseInt(group, 16));
}

function inner(groups: number[]): number[] {
  return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff];
}

function publicV6(groups: number[]): boolean {
  const [g0, g1, g2, g3, g4, g5] = groups;
  const zero = g2 === 0 && g3 === 0 && g4 === 0;
  if (g0 === 0 && g1 === 0 && zero && (g5 === 0xffff || g5 === 0)) return publicV4(inner(groups));
  if (g0 === 0x64 && g1 === 0xff9b && zero && g5 === 0) return publicV4(inner(groups));
  if (g0 >> 13 !== 1) return false;
  return !(
    (g0 === 0x2001 && (g1 <= 0x01ff || g1 === 0x0db8)) ||
    g0 === 0x2002 ||
    (g0 === 0x3fff && g1 <= 0x0fff)
  );
}

function hostAllowed(host: string): boolean {
  const v4 = ipv4(host);
  if (v4) return publicV4(v4);
  const v6 = ipv6(host);
  if (v6) return publicV6(v6);
  return (
    host.includes('.') &&
    !lan.some((suffix) => under(host, suffix)) &&
    !reserved.some((suffix) => under(host, suffix)) &&
    !walled.some((suffix) => under(host, suffix))
  );
}

function plain(text: string): string | null {
  let value = text;
  for (let round = 0; round < 4; round++) {
    let next: string;
    try {
      next = decodeURIComponent(value);
    } catch {
      return null;
    }
    if (next === value) return value.toLowerCase();
    value = next;
  }
  return null;
}

function sensitive(url: URL): boolean {
  const path = plain(url.pathname);
  if (path === null || path.includes('/cdn-cgi/access/')) return true;
  const segments = path.split(/[/\\;]/).filter(Boolean);
  if (segments[0] === 'auth' || segments.some((segment) => signIns.has(segment))) return true;
  return [...url.searchParams.keys()].some((name) => {
    const key = plain(name);
    return key === null || secrets.has(key);
  });
}

export function linkKey(input: string): string {
  const url = new URL(input);
  url.hash = '';
  const kept = [...url.searchParams].filter(([name]) => !tracking.test(name));
  kept.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  url.search = new URLSearchParams(kept).toString();
  if (url.pathname.length > 1 && url.pathname.endsWith('/'))
    url.pathname = url.pathname.slice(0, -1);
  return url.toString();
}

export function unfurlable(href: string, origin?: string): Unfurlable | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password || url.origin === origin) return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || !hostAllowed(host)) return null;
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  if (!ports.has(port) || sensitive(url)) return null;
  url.hash = '';
  const plain = url.toString();
  return { url: plain, key: linkKey(plain), host: host.replace(/^www\./, '') };
}
