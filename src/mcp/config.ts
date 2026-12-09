import { hash } from '../licks/sources.ts';
import type { McpRefusal, McpRefusalCode } from '../services.ts';

export type McpExposure = 'codemode' | 'deferred' | 'direct' | 'hidden';

export interface McpServerConfig {
  url: string;
  headers?: Record<string, string>;
  exposure?: McpExposure;
  toolExposure?: Record<string, McpExposure>;
  enabled?: boolean;
  timeout?: number;
  description?: string;
  oauth?: McpOAuthConfig;
}

export interface McpOAuthConfig {
  clientId?: string;
  clientName?: string;
  scope?: string;
  authServerMetadataUrl?: string;
}

export interface McpServerEntry {
  name: string;
  config: McpServerConfig;
  plugin?: string;
}

export interface McpConfigProblem {
  server?: string;
  field?: string;
  message: string;
  code?: McpRefusalCode;
}

export interface McpRefusedServer extends McpRefusal {
  name: string;
  host: string;
}

export interface McpConfig {
  servers: McpServerEntry[];
  problems: McpConfigProblem[];
  refused: McpRefusedServer[];
}

const SERVER_NAME = /^[A-Za-z0-9_-]+$/;
const EXPOSURES: readonly string[] = ['codemode', 'deferred', 'direct', 'hidden'];
const ALIASES: Record<string, McpExposure> = { 'codemode-deferred': 'codemode' };
const ACCEPTED = new Set([
  'type',
  'url',
  'headers',
  'exposure',
  'toolExposure',
  'enabled',
  'timeout',
  'description',
  'oauth',
]);
const OAUTH_STRINGS = ['clientId', 'clientName', 'scope', 'authServerMetadataUrl'];
const OAUTH_REFUSED: Record<string, string> = {
  clientSecret: 'a client secret would have to live in mcp.json; SLICC signs in as a public client',
  callbackPort: 'SLICC signs in through its own page, not a loopback port',
  callbackUrl: 'SLICC signs in through its own page, not a loopback URL',
  clientRegistration:
    'SLICC registers dynamically, sends a client metadata document or uses oauth.clientId',
};
const SECRET_HEADER = /authorization|cookie|token|key|secret|password|session/i;
const SECRET_PARAM = /token|key|secret|password|signature|sig|auth|code/i;
const PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const SCHEME = /^\s*(?:bearer|basic|token|apikey|api-key)\s+/i;
const COOKIE_PAIR = /^(?:[!#$%&'*+.^_`|~0-9A-Za-z-]+=)?(?:\$\{[A-Za-z_][A-Za-z0-9_]*\})+$/;
const MAX_TOOL_NAME = 64;
export const DEFAULT_TIMEOUT_SECONDS = 60;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function alias(value: unknown): unknown {
  return typeof value === 'string' ? (ALIASES[value] ?? value) : value;
}

function isExposure(value: unknown): value is McpExposure {
  return typeof value === 'string' && EXPOSURES.includes(value);
}

export function placeholders(value: string): string[] {
  return [...value.matchAll(PLACEHOLDER)].map((match) => match[1] as string);
}

export function literalSecret(header: string, value: string): boolean {
  if (!SECRET_HEADER.test(header)) return false;
  if (header.toLowerCase() === 'cookie')
    return value.split(';').some((pair) => pair.trim() !== '' && !COOKIE_PAIR.test(pair.trim()));
  return value.replace(PLACEHOLDER, '').replace(SCHEME, '').trim() !== '';
}

function urlSecret(url: URL): string | undefined {
  if (url.username || url.password) return 'url';
  for (const name of url.searchParams.keys()) if (SECRET_PARAM.test(name)) return `url ?${name}`;
  return undefined;
}

export type Failed = McpConfigProblem & { code: McpRefusalCode };
type Checked = McpServerConfig | Failed;

export function fail(
  server: string,
  code: McpRefusalCode,
  message: string,
  field?: string
): Failed {
  return { server, ...(field ? { field } : {}), message, code };
}

function checkHeaders(name: string, headers: unknown): Failed | undefined {
  if (headers === undefined) return undefined;
  if (!isRecord(headers) || !Object.values(headers).every((value) => typeof value === 'string'))
    return fail(name, 'invalid', 'headers must map names to strings', 'headers');
  for (const [header, value] of Object.entries(headers as Record<string, string>)) {
    if (value.trim().startsWith('!'))
      return fail(
        name,
        'invalid',
        `headers.${header} runs a command, which SLICC can't do`,
        `headers.${header}`
      );
    if (literalSecret(header, value))
      return fail(
        name,
        'header-secret',
        `headers.${header} holds a literal secret. mcp.json takes no secrets: write \${NAME} instead, and add the value in Settings › MCP servers`,
        `headers.${header}`
      );
  }
  return undefined;
}

export function ownOrigin(origin: string): string {
  return `MCP never reaches this page's own origin, ${origin}: a request there would reach SLICC itself`;
}

function onPage(name: string, field: string, url: string, origin?: string): Failed | undefined {
  if (origin === undefined || new URL(url).origin !== origin) return undefined;
  return fail(name, 'bad-url', `${field} is refused. ${ownOrigin(origin)}`, field);
}

function checkOAuth(
  name: string,
  value: Record<string, unknown>,
  origin?: string
): Failed | undefined {
  const { oauth } = value;
  if (oauth === undefined) return undefined;
  if (!isRecord(oauth)) return fail(name, 'invalid', 'oauth must be an object', 'oauth');
  if (Object.keys(value.headers ?? {}).some((header) => header.toLowerCase() === 'authorization'))
    return fail(name, 'invalid', 'oauth and an Authorization header exclude each other', 'oauth');
  for (const [key, entry] of Object.entries(oauth)) {
    const refused = OAUTH_REFUSED[key];
    if (refused)
      return fail(name, 'invalid', `oauth.${key} is not supported: ${refused}`, `oauth.${key}`);
    if (!OAUTH_STRINGS.includes(key))
      return fail(name, 'invalid', `oauth.${key} is not a known field`, `oauth.${key}`);
    if (typeof entry !== 'string' || !entry.trim())
      return fail(name, 'invalid', `oauth.${key} must be a non-empty string`, `oauth.${key}`);
  }
  const metadata = oauth.authServerMetadataUrl as string | undefined;
  if (
    metadata !== undefined &&
    (!URL.canParse(metadata) || new URL(metadata).protocol !== 'https:')
  )
    return fail(
      name,
      URL.canParse(metadata) ? 'insecure-url' : 'bad-url',
      'oauth.authServerMetadataUrl must be an https URL',
      'oauth.authServerMetadataUrl'
    );
  return metadata === undefined
    ? undefined
    : onPage(name, 'oauth.authServerMetadataUrl', metadata, origin);
}

export function usesOAuth(config: McpServerConfig): boolean {
  return !Object.keys(config.headers ?? {}).some(
    (header) => header.toLowerCase() === 'authorization'
  );
}

function checkExposures(name: string, value: Record<string, unknown>): Failed | undefined {
  const allowed = EXPOSURES.map((item) => `"${item}"`).join(', ');
  if (value.exposure !== undefined && !isExposure(value.exposure))
    return fail(name, 'invalid', `exposure must be one of ${allowed}`, 'exposure');
  if (value.toolExposure === undefined) return undefined;
  if (!isRecord(value.toolExposure))
    return fail(name, 'invalid', 'toolExposure must map tool names to exposures', 'toolExposure');
  for (const [tool, exposure] of Object.entries(value.toolExposure))
    if (!isExposure(exposure))
      return fail(
        name,
        'invalid',
        `toolExposure "${tool}" must be one of ${allowed}`,
        `toolExposure.${tool}`
      );
  return undefined;
}

function checkFields(name: string, value: Record<string, unknown>): Failed | undefined {
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean')
    return fail(name, 'invalid', 'enabled must be a boolean', 'enabled');
  if (value.description !== undefined && typeof value.description !== 'string')
    return fail(name, 'invalid', 'description must be a string', 'description');
  if (value.timeout !== undefined && (typeof value.timeout !== 'number' || !(value.timeout > 0)))
    return fail(name, 'invalid', 'timeout must be a positive number of seconds', 'timeout');
  return undefined;
}

function checkTransport(
  name: string,
  value: Record<string, unknown>,
  origin?: string
): Failed | undefined {
  if (value.command !== undefined || value.type === 'stdio')
    return fail(
      name,
      'stdio',
      'stdio servers need slicc-kernel#68, so this one is skipped',
      'command'
    );
  if (value.type === 'sse')
    return fail(
      name,
      'sse',
      'the legacy SSE transport is not supported; use the streamable HTTP URL',
      'type'
    );
  if (value.type !== undefined && value.type !== 'http' && value.type !== 'streamable-http')
    return fail(name, 'invalid', 'type must be "http" or "streamable-http"', 'type');
  if (typeof value.url !== 'string')
    return fail(name, 'bad-url', 'needs a "url" (streamable HTTP)', 'url');
  if (!URL.canParse(value.url) || !/^https?:$/.test(new URL(value.url).protocol))
    return fail(name, 'bad-url', 'url must be an http or https URL', 'url');
  const secret = urlSecret(new URL(value.url));
  if (secret)
    return fail(
      name,
      'url-secret',
      `${secret} holds a literal secret. Put it in a header as \${NAME} and add the value in Settings › MCP servers`,
      'url'
    );
  return onPage(name, 'url', value.url, origin);
}

export function validateServer(name: string, raw: unknown, origin?: string): Checked {
  if (!SERVER_NAME.test(name))
    return fail(
      name,
      'bad-name',
      `invalid server name "${name}" (use letters, digits, "_" and "-")`
    );
  if (!isRecord(raw)) return fail(name, 'not-object', 'must be an object');
  const value: Record<string, unknown> = { ...raw, exposure: alias(raw.exposure) };
  if (raw.exposure === undefined) delete value.exposure;
  if (isRecord(raw.toolExposure))
    value.toolExposure = Object.fromEntries(
      Object.entries(raw.toolExposure).map(([tool, exposure]) => [tool, alias(exposure)])
    );
  if (value.auth !== undefined)
    return fail(name, 'invalid', 'auth is not supported in SLICC yet', 'auth');
  const problem =
    checkTransport(name, value, origin) ??
    checkHeaders(name, value.headers) ??
    checkOAuth(name, value, origin) ??
    checkExposures(name, value) ??
    checkFields(name, value);
  if (problem) return problem;
  const config: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value))
    if (ACCEPTED.has(key) && key !== 'type') config[key] = entry;
  return config as unknown as McpServerConfig;
}

export function canonical(name: string): string {
  return name.replace(/-/g, '_');
}

function hostOf(raw: unknown): string {
  const url = isRecord(raw) ? raw.url : undefined;
  return typeof url === 'string' && URL.canParse(url) ? new URL(url).host : '';
}

export function parseMcpConfig(text: string | undefined, origin?: string): McpConfig {
  if (text === undefined || text.trim() === '') return { servers: [], problems: [], refused: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      servers: [],
      problems: [{ message: `not valid JSON: ${(error as Error).message}` }],
      refused: [],
    };
  }
  if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers)))
    return { servers: [], problems: [{ message: 'mcpServers must be an object' }], refused: [] };
  const servers: McpServerEntry[] = [];
  const problems: McpConfigProblem[] = [];
  const refused: McpRefusedServer[] = [];
  const seen = new Set<string>();
  const refuse = (name: string, raw: unknown, problem: Failed) => {
    problems.push(problem);
    refused.push({ name, host: hostOf(raw), code: problem.code, reason: problem.message });
  };
  for (const [name, raw] of Object.entries((parsed.mcpServers ?? {}) as Record<string, unknown>)) {
    const checked = validateServer(name, raw, origin);
    if ('message' in checked) {
      refuse(name, raw, checked);
      continue;
    }
    if (seen.has(canonical(name))) {
      const twin = 'names that differ only in "-" and "_" count as the same server';
      refuse(name, raw, fail(name, 'duplicate', twin));
      continue;
    }
    seen.add(canonical(name));
    servers.push({ name, config: checked });
  }
  return { servers, problems, refused };
}

function patternRegExp(pattern: string): RegExp {
  const source = pattern
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${source}$`);
}

export function nameMatcher(entries: readonly string[]): (name: string) => boolean {
  const names = new Set(entries.filter((entry) => !entry.includes('*')));
  const patterns = entries.filter((entry) => entry.includes('*')).map(patternRegExp);
  return (name) => names.has(name) || patterns.some((pattern) => pattern.test(name));
}

export function toolExposure(config: McpServerConfig, tool: string): McpExposure {
  const overrides = config.toolExposure ?? {};
  const exact = overrides[tool];
  if (exact !== undefined) return exact;
  for (const [pattern, exposure] of Object.entries(overrides))
    if (pattern.includes('*') && patternRegExp(pattern).test(tool)) return exposure;
  return config.exposure ?? 'codemode';
}

export function mcpNamespace(server: string): string {
  return `mcp__${canonical(server)}`;
}

export function mcpToolName(
  server: string,
  tool: string,
  taken: (name: string) => boolean = () => false
): string {
  const name = `mcp__${server}__${tool}`.replace(/[^A-Za-z0-9_]/g, '_');
  if (name.length <= MAX_TOOL_NAME && !taken(name)) return name;
  const suffix = hash(`${server}\0${tool}`).padStart(7, '0').slice(0, 7);
  return `${name.slice(0, MAX_TOOL_NAME - suffix.length - 1)}_${suffix}`;
}

export function sameConfig(a: McpServerConfig, b: McpServerConfig): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
