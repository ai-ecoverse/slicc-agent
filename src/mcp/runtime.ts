import type { Context } from '@earendil-works/chord/context';
import type { Registry } from '@earendil-works/pi-durable';
import type { ExecutionEnv, FileWatcher, WatchTarget } from '@earendil-works/pi-durable/env';
import { StreamableHttpTransport } from '@earendil-works/pi-mcp';
import type { Trust } from '../files/trust.ts';
import type { LickEvent, Licks } from '../licks/licks.ts';
import { hash } from '../licks/sources.ts';
import { loadPlugins, type PluginPlace } from '../plugins/plugins.ts';
import type { McpServerSource } from '../secrets/endpoints.ts';
import { scrubText } from '../secrets/scrub.ts';
import type { PlainStore } from '../secrets/store.ts';
import { type McpAccounts, mcpAccounts } from './accounts.ts';
import { McpCatalog } from './catalog.ts';
import {
  type McpConfig,
  type McpConfigProblem,
  type McpServerEntry,
  parseMcpConfig,
  sameConfig,
  usesOAuth,
} from './config.ts';
import { McpServerConnection } from './connection.ts';
import { type McpRecords, resolveHeaders, secretNames } from './credentials.ts';
import { mcpFile } from './file.ts';
import { authProvider as oauthAuth, StoredOAuth } from './oauth.ts';
import { offPage } from './off-page.ts';
import { configPath, logPath, pluginStatePath, shown } from './paths.ts';
import { loadPluginServers, readState, type TurnedOn, turnedOn, writeState } from './plugins.ts';
import { patchSse } from './sse.ts';

export const MCP_LOG_MAX_BYTES = 5 * 1024 * 1024;

export { configPath, logPath, shown } from './paths.ts';

export interface McpVault {
  records: McpRecords & {
    refresh(context: Context): Promise<void>;
    state: { subscribe(listener: () => void): () => void };
  };
  fetch(server: string, base: typeof fetch): typeof fetch;
  grant(server: string, base: typeof fetch): typeof fetch;
  servers(list: readonly McpServerSource[]): Promise<void>;
  token(server: string, url: string): Promise<void>;
}

export interface McpAttach {
  licks: Licks;
  env: ExecutionEnv;
  home: string;
  agentDir?: string;
  trust: Pick<Trust, 'marks'>;
  store: PlainStore;
  vault: McpVault;
  fetch: typeof fetch;
  version: string;
  reloadMs: number;
  codemode: boolean;
  toolSearch: boolean;
  cors: boolean;
  redirect: string;
  origin: string;
  redirects: () => boolean;
  places?: () => Promise<PluginPlace[]>;
}

export interface ServerStatus {
  name: string;
  state: string;
  tools: number;
  error?: string;
}

export type { McpAccounts } from './accounts.ts';

export interface McpRuntime extends McpAccounts {
  status(): ServerStatus[];
  reload(context: Context): Promise<void>;
  close(context: Context): Promise<void>;
}

export function problemLick(
  problem: McpConfigProblem,
  home: string,
  dir?: string,
  path = configPath(home, dir)
): LickEvent {
  const file = shown(path, home);
  const where = problem.server ? `server "${problem.server}"` : file;
  const field = problem.field ? `, field ${problem.field}` : '';
  return {
    channel: 'fswatch',
    source: `mcp:${file}`,
    title: `MCP config problem: ${where}${field}`,
    text: problem.message,
    body: `${file}: the entry is skipped until it is fixed. The format is in the slicc-agent README.`,
    target: 'cone',
    severity: 'warn',
    eventId: `${problem.server ?? ''}\n${problem.field ?? ''}\n${problem.message}`,
  };
}

const CORS_ERROR = /failed to fetch|networkerror|load failed|cors/i;

export function stateLick(connection: McpServerConnection, cors: boolean): LickEvent | undefined {
  const name = connection.name;
  const base = { channel: 'fswatch' as const, source: `mcp:${name}`, target: 'cone' as const };
  if (connection.state === 'needs-secret')
    return {
      ...base,
      title: `MCP server "${name}" needs a token`,
      text: `Its headers use ${connection.missing.map((item) => `\${${item}}`).join(', ')}. Add the value in Settings › MCP servers.`,
      severity: 'warn',
      eventId: `${name}\nsecret\n${connection.missing.join(',')}`,
    };
  if (connection.state === 'needs-auth')
    return {
      ...base,
      title: secretNames(connection.entry.config).length
        ? `MCP server "${name}" rejected its token`
        : `MCP server "${name}" needs sign-in`,
      text: connection.signInMessage(),
      severity: 'warn',
      eventId: `${name}\nauth`,
    };
  if (connection.state !== 'failed') return undefined;
  const error = connection.error ?? 'unknown error';
  const blocked = cors && CORS_ERROR.test(error);
  return {
    ...base,
    title: `MCP server "${name}" can't connect`,
    text: blocked
      ? "SLICC reaches it with the page's own fetch, and the server sends no CORS headers. Link the `slicc` CLI or connect the SLICC extension; either fetches without CORS."
      : error,
    severity: 'warn',
    eventId: `${name}\nfailed\n${blocked ? 'cors' : error}`,
  };
}

export function connectedLick(connection: McpServerConnection): LickEvent {
  const count = connection.tools.length;
  const { url } = connection.entry.config;
  return {
    channel: 'fswatch',
    source: `mcp:${connection.name}`,
    title: `MCP server "${connection.name}" connected`,
    text: `${new URL(url).host} offers ${count} tool${count === 1 ? '' : 's'}.`,
    target: 'cone',
    eventId: `${connection.name}\nconnected\n${hash(url)}`,
  };
}

export function logLine(server: string, params: unknown, at: Date): string {
  const { level, logger, data } = (params ?? {}) as {
    level?: string;
    logger?: string;
    data?: unknown;
  };
  const text = typeof data === 'string' ? data : (JSON.stringify(data) ?? '');
  return `${at.toISOString()} [${server}] ${level ?? 'info'}${logger ? ` ${logger}` : ''}: ${text}\n`;
}

function serverLog(options: McpAttach, context: Context) {
  let logging = Promise.resolve();
  const path = logPath(options.home, options.agentDir);
  const { env } = options;
  return {
    write(connection: McpServerConnection, params: unknown) {
      const text = logLine(connection.name, params, new Date());
      logging = logging.then(async () => {
        const line = await scrubText(text);
        const info = await env.fileInfo(path, context);
        if (info.ok && info.value.size > MCP_LOG_MAX_BYTES)
          await env.renameFile(path, `${path}.1`, context);
        await env.appendFile(path, line, context);
      });
    },
    settled: () => logging,
  };
}

export function rewatcher(env: ExecutionEnv, onChange: () => void) {
  let watcher: FileWatcher | undefined;
  let watching: string | undefined;
  return {
    async watch(targets: WatchTarget[], context: Context) {
      const key = JSON.stringify(targets);
      if (key === watching) return;
      watching = key;
      await watcher?.stop(context);
      const watched = await env.watch(targets, onChange, context);
      watcher = watched.ok ? watched.value : undefined;
    },
    stop: (context: Context) => watcher?.stop(context),
  };
}

export function switcher(
  env: ExecutionEnv,
  path: string,
  home: string,
  reload: () => Promise<void>,
  context: Context
) {
  let turning: Promise<unknown> = Promise.resolve();
  return (entry: McpServerEntry, on: boolean) => {
    const next = turning.then(async () => {
      const kept = (await readState(env, path, context)).filter(
        (item) => item.plugin !== entry.plugin || item.server !== entry.name
      );
      const state = on
        ? [...kept, { plugin: entry.plugin as string, server: entry.name, config: entry.config }]
        : kept;
      if (!(await writeState(env, path, state, context)))
        throw new Error(`Couldn't write ${shown(path, home)}, so "${entry.name}" is unchanged.`);
      await reload();
    });
    turning = next.catch(() => undefined);
    return next;
  };
}

export async function attachMcp(
  catalog: McpCatalog,
  options: McpAttach,
  context: Context
): Promise<McpRuntime> {
  const { env, home } = options;
  catalog.codemodeOn = options.codemode;
  catalog.toolSearchOn = options.toolSearch;
  const reported = new Set<string>();
  const report = async (lick: LickEvent | undefined, using: Context) => {
    const key = `${lick?.source}\n${lick?.eventId}`;
    if (!lick?.eventId || reported.has(key)) return;
    reported.add(key);
    await options.licks.deliver(lick, using).catch(() => undefined);
  };
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  let initial: Set<string> = new Set();
  let first = true;
  let listed: McpConfig = { servers: [], problems: [], refused: [] };
  const log = serverLog(options, context);
  const { vault } = options;
  const base = offPage(options.fetch, options.origin, options.redirects);
  const fetcher = (server: string) => vault.fetch(server, base);
  const oauth = (entry: McpServerEntry) => new StoredOAuth(entry, options.store, options.redirect);
  const transport = async (entry: McpServerEntry) => {
    const resolved = resolveHeaders(entry.name, entry.config, vault.records);
    if (!resolved.ok) return { missing: resolved.missing };
    const authProvider = usesOAuth(entry.config) ? oauthAuth(oauth(entry), entry) : undefined;
    return {
      transport: new StreamableHttpTransport({
        url: entry.config.url,
        headers: resolved.headers,
        fetch: fetcher(entry.name),
        ...(authProvider ? { authProvider } : {}),
      }),
    };
  };
  const register = (entries: Iterable<McpServerEntry>) =>
    vault
      .servers(
        [...entries].map((entry) => ({
          server: entry.name,
          url: entry.config.url,
          names: secretNames(entry.config),
        }))
      )
      .catch(() => undefined);
  const open = (entry: McpServerEntry) => {
    const connection = new McpServerConnection({
      entry,
      version: options.version,
      transport,
      onTools: () => catalog.rebuild(),
      onLog: log.write,
      onChange: (changed) => {
        if (catalog.connections.get(changed.name) !== changed) return;
        if (changed.state === 'connected' && !initial.has(changed.name))
          void report(connectedLick(changed), context);
        void report(stateLick(changed, options.cors), context);
        if (changed.state !== 'connected') catalog.rebuild();
        notify();
      },
    });
    catalog.connections.set(entry.name, connection);
    void connection.getClient().catch(() => undefined);
  };
  const statePath = pluginStatePath(home, options.agentDir);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void reload(context).catch(() => undefined), options.reloadMs);
  };
  const watcher = rewatcher(env, schedule);
  const watch = (places: readonly PluginPlace[], using: Context) =>
    watcher.watch(
      [
        { path: configPath(home, options.agentDir) },
        { path: statePath },
        ...places.map((place) => ({ path: place.dir, recursive: true })),
      ],
      using
    );
  let turned: TurnedOn[] = [];
  const reload = async (using: Context) => {
    const read = await env.readTextFile(configPath(home, options.agentDir), using);
    const parsed = parseMcpConfig(read.ok ? read.value : undefined, options.origin);
    for (const problem of parsed.problems)
      await report(problemLick(problem, home, options.agentDir), using);
    const places = (await options.places?.()) ?? [];
    await watch(places, using);
    const plugged = await loadPluginServers(places, parsed, options.origin, loadPlugins, using);
    for (const problem of plugged.problems) {
      const taints = await options.trust.marks(problem.file, using);
      await report(
        {
          ...problemLick(problem, home, options.agentDir, problem.file),
          ...(taints.length ? { taints, followUp: true } : {}),
        },
        using
      );
    }
    turned = await readState(env, statePath, using);
    listed = { ...parsed, servers: [...parsed.servers, ...plugged.servers] };
    const wanted = new Map(
      listed.servers
        .filter(
          (entry) => entry.config.enabled !== false && (!entry.plugin || turnedOn(turned, entry))
        )
        .map((entry) => [entry.name, entry])
    );
    const closing: Promise<void>[] = [];
    for (const [name, connection] of [...catalog.connections]) {
      const next = wanted.get(name);
      if (next && sameConfig(next.config, connection.entry.config)) continue;
      catalog.connections.delete(name);
      closing.push(connection.close());
    }
    if (first) initial = new Set(wanted.keys());
    first = false;
    void register(wanted.values());
    for (const [name, entry] of wanted) if (!catalog.connections.has(name)) open(entry);
    catalog.rebuild();
    notify();
    await Promise.all(closing);
  };
  const turn = switcher(env, statePath, home, () => reload(context), context);
  await reload(context);
  const restart = (connection: McpServerConnection) => {
    open(connection.entry);
    void connection.close();
    catalog.rebuild();
  };
  const stopRecords = vault.records.state.subscribe(() => {
    for (const connection of [...catalog.connections.values()])
      if (connection.state === 'needs-secret') restart(connection);
    notify();
  });
  return {
    ...mcpAccounts(
      catalog,
      {
        records: vault.records,
        oauth,
        fetch: fetcher,
        grant: (server) => vault.grant(server, fetcher(server)),
        register: (server, url) => vault.token(server, url),
        listed: () => listed,
        file: mcpFile(env, configPath(home, options.agentDir), home, context, options.origin),
        plugins: { on: (entry) => turnedOn(turned, entry), turn },
      },
      restart,
      listeners
    ),
    status: () =>
      [...catalog.connections.values()].map((connection) => ({
        name: connection.name,
        state: connection.state,
        tools: connection.tools.length,
        ...(connection.error ? { error: connection.error } : {}),
      })),
    reload,
    async close(using) {
      clearTimeout(timer);
      stopRecords();
      await watcher.stop(using);
      const all = [...catalog.connections.values()];
      catalog.connections.clear();
      await Promise.all(all.map((connection) => connection.close()));
      catalog.rebuild();
      await log.settled();
    },
  };
}

export async function startMcp(
  registry: Registry,
  options: McpAttach,
  context: Context
): Promise<{ catalog: McpCatalog; runtime: McpRuntime }> {
  patchSse();
  const catalog = new McpCatalog(registry);
  return { catalog, runtime: await attachMcp(catalog, options, context) };
}
