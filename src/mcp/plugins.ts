import type { Context } from '@earendil-works/chord/context';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { component, type Plugin, type PluginPlace, specVersion } from '../plugins/plugins.ts';
import {
  canonical,
  type Failed,
  fail,
  isRecord,
  type McpConfig,
  type McpConfigProblem,
  type McpServerConfig,
  type McpServerEntry,
  sameConfig,
  validateServer,
} from './config.ts';
import { replace } from './file.ts';

export type PluginProblem = McpConfigProblem & { file: string };

export interface PluginServers {
  servers: McpServerEntry[];
  problems: PluginProblem[];
  file?: string;
}

export interface TurnedOn {
  plugin: string;
  server: string;
  config: McpServerConfig;
}

const SPEC_FIELDS: Record<string, readonly string[]> = {
  '1.0.0': ['type', 'url', 'headers'],
  '1.1.0': ['type', 'url', 'headers', 'extensions'],
};
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/;

function specHeaders(name: string, headers: unknown): Failed | undefined {
  if (!isRecord(headers)) return undefined;
  const seen = new Set<string>();
  for (const [header, value] of Object.entries(headers)) {
    const lower = header.toLowerCase();
    if (seen.has(lower))
      return fail(
        name,
        'invalid',
        `headers.${header} repeats a header name in another case`,
        `headers.${header}`
      );
    seen.add(lower);
    if (typeof value === 'string' && value.includes('${'))
      return fail(
        name,
        'invalid',
        `headers.${header} holds a placeholder, but Agent Plugins headers are sent as written, so the server has to sign in instead`,
        `headers.${header}`
      );
  }
  return undefined;
}

function specUrl(name: string, url: unknown): Failed | undefined {
  if (typeof url !== 'string' || !URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol))
    return fail(name, 'bad-url', 'url must be an absolute http or https URL', 'url');
  const parsed = new URL(url);
  if (parsed.hash || url.includes('#'))
    return fail(name, 'bad-url', 'url must not have a fragment', 'url');
  if (parsed.protocol === 'http:' && !LOOPBACK.test(parsed.hostname))
    return fail(name, 'insecure-url', 'url must be https, or http on a loopback host', 'url');
  return undefined;
}

export function specServer(
  name: string,
  raw: unknown,
  spec: string,
  origin?: string
): McpServerConfig | Failed {
  if (!isRecord(raw)) return fail(name, 'not-object', 'must be an object');
  if (raw.type === 'stdio')
    return fail(
      name,
      'stdio',
      'stdio servers need slicc-kernel#68, so this one is skipped',
      'type'
    );
  if (raw.type === 'sse')
    return fail(name, 'sse', 'the legacy SSE transport is not supported', 'type');
  if (raw.type !== 'streamable-http')
    return fail(name, 'invalid', 'type must be "stdio", "streamable-http" or "sse"', 'type');
  const fields = SPEC_FIELDS[spec] as readonly string[];
  const extra = Object.keys(raw).find((field) => !fields.includes(field));
  if (extra)
    return fail(name, 'invalid', `${extra} isn't a field of a streamable-http server`, extra);
  const { extensions } = raw;
  if (
    extensions !== undefined &&
    !(isRecord(extensions) && Object.values(extensions).every(isRecord))
  )
    return fail(name, 'invalid', 'extensions must be an object of objects', 'extensions');
  const wrong = specUrl(name, raw.url) ?? specHeaders(name, raw.headers);
  if (wrong) return wrong;
  const entry = { url: raw.url, ...(raw.headers === undefined ? {} : { headers: raw.headers }) };
  return validateServer(name, entry, origin);
}

function parsed(
  text: string,
  file: string
): { root?: Record<string, unknown>; problem?: PluginProblem } {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch (error) {
    return { problem: { file, message: `not valid JSON: ${(error as Error).message}` } };
  }
  if (!isRecord(root) || !isRecord(root.mcpServers))
    return { problem: { file, message: 'mcpServers must be an object' } };
  return { root };
}

function topLevel(root: Record<string, unknown>, plugin: Plugin): string | undefined {
  const extra = Object.keys(root).find((key) => key !== '$schema' && key !== 'mcpServers');
  if (extra) return `${extra} isn't an Agent Plugins mcp.json field`;
  const version = specVersion(root.$schema, 'mcp');
  if (!version)
    return `$schema must name the Agent Plugins ${plugin.spec} MCP schema, as plugin.json does`;
  if (version !== plugin.spec)
    return `$schema names Agent Plugins ${version}, but plugin.json names ${plugin.spec}`;
  return undefined;
}

export function serversOf(
  text: string,
  plugin: Plugin,
  file: string,
  origin?: string
): PluginServers {
  const read = parsed(text, file);
  const skipped = (message: string): PluginServers => ({
    servers: [],
    problems: [{ file, message: `${message}, so the plugin's MCP servers are skipped` }],
    file,
  });
  if (read.problem) return skipped(read.problem.message);
  const root = read.root as Record<string, unknown>;
  const wrong = plugin.spec ? topLevel(root, plugin) : undefined;
  if (wrong) return skipped(wrong);
  const servers: McpServerEntry[] = [];
  const problems: PluginProblem[] = [];
  const seen = new Set<string>();
  for (const [name, raw] of Object.entries(root.mcpServers as Record<string, unknown>)) {
    const checked = plugin.spec
      ? specServer(name, raw, plugin.spec, origin)
      : validateServer(name, raw, origin);
    if ('message' in checked) {
      problems.push({ ...checked, file });
      continue;
    }
    if (seen.has(canonical(name))) {
      problems.push({
        file,
        server: name,
        message: 'names that differ only in "-" and "_" count as the same server',
      });
      continue;
    }
    seen.add(canonical(name));
    servers.push({ name, config: checked, plugin: plugin.name });
  }
  return { servers, problems, file };
}

export async function pluginServers(
  plugin: Plugin,
  origin: string | undefined,
  context: Context
): Promise<PluginServers> {
  const names = plugin.spec ? ['mcp.json'] : ['.mcp.json', 'mcp.json'];
  for (const name of names) {
    const found = await component(plugin, name, 'file', context);
    if (found.problem)
      return {
        servers: [],
        problems: [{ file: found.problem.path, message: found.problem.message }],
      };
    if (!found.real) continue;
    const file = `${plugin.dir}/${name}`;
    const read = await plugin.files.readTextFile(found.real, context);
    if (!read.ok)
      return {
        servers: [],
        problems: [{ file, message: `can't be read: ${read.error.message}, so it is skipped` }],
        file,
      };
    return serversOf(read.value, plugin, file, origin);
  }
  return { servers: [], problems: [] };
}

export function mergePlugins(user: McpConfig, found: readonly PluginServers[]): PluginServers {
  const owners = new Map<string, string | null>();
  for (const { name } of [...user.servers, ...user.refused]) owners.set(canonical(name), null);
  const servers: McpServerEntry[] = [];
  const problems: PluginProblem[] = found.flatMap((item) => item.problems);
  for (const item of found)
    for (const entry of item.servers) {
      const key = canonical(entry.name);
      const owner = owners.get(key);
      if (owner === undefined) {
        owners.set(key, entry.plugin as string);
        servers.push(entry);
        continue;
      }
      problems.push({
        file: item.file as string,
        server: entry.name,
        message:
          owner === null
            ? "mcp.json has a server of this name, and it wins, so the plugin's is skipped"
            : `the Agent Plugin "${owner}" has a server of this name and was found first, so this one is skipped`,
      });
    }
  return { servers, problems };
}

export async function loadPluginServers(
  places: readonly PluginPlace[],
  user: McpConfig,
  origin: string | undefined,
  load: (places: readonly PluginPlace[], context: Context) => Promise<{ plugins: Plugin[] }>,
  context: Context
): Promise<PluginServers> {
  const { plugins } = await load(places, context);
  const found: PluginServers[] = [];
  for (const plugin of plugins) found.push(await pluginServers(plugin, origin, context));
  return mergePlugins(user, found);
}

export function turnedOn(state: readonly TurnedOn[], entry: McpServerEntry): boolean {
  return state.some(
    (item) =>
      item.plugin === entry.plugin &&
      item.server === entry.name &&
      sameConfig(item.config, entry.config)
  );
}

export async function readState(
  env: Pick<ExecutionEnv, 'readTextFile'>,
  path: string,
  context: Context
): Promise<TurnedOn[]> {
  const read = await env.readTextFile(path, context);
  if (!read.ok) return [];
  try {
    const state = JSON.parse(read.value) as { on?: unknown };
    return Array.isArray(state.on)
      ? state.on.filter(
          (item): item is TurnedOn =>
            isRecord(item) &&
            typeof item.plugin === 'string' &&
            typeof item.server === 'string' &&
            isRecord(item.config)
        )
      : [];
  } catch {
    return [];
  }
}

export async function writeState(
  env: ExecutionEnv,
  path: string,
  state: readonly TurnedOn[],
  context: Context
): Promise<boolean> {
  return replace(env, path, `${JSON.stringify({ on: state }, null, 2)}\n`, context);
}
