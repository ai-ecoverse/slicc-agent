import type { Context } from '@earendil-works/chord/context';
import type { Harness, Registry, ToolRegistration } from '@earendil-works/pi-durable';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { type Agents, live } from '../agents.ts';
import type { ProcessGroups } from '../kernel/groups.ts';
import { type Layout, LEGACY, ROOT_USER } from '../layout.ts';
import type { Licks } from '../licks/licks.ts';
import {
  DEFAULT_LIMITS,
  loadRoles,
  PACKAGE_ROOTS,
  packageDirs,
  type Roles,
} from '../roles/roles.ts';
import type { Choosable } from '../selection.ts';
import { cliCommand, setupWorkflows, workflowEngine } from '../workflow/index.ts';
import { type CliOptions, createCli, RUN_DIR } from './cli.ts';
import { scoopsExtension, scoopTasks } from './extension.ts';
import {
  CONTROL_DIR,
  type ControlPlane,
  controlPlane,
  type PlaneOptions,
  PROTOCOL_MARK,
} from './requests.ts';
import { choosable, createScoops, type Scoops, type ScoopsHost } from './service.ts';

export const BUILTIN_ROLES = ['scout', 'worker', 'reviewer', 'oracle', 'delegate', 'gelatiere'];
export const PNPM_HOME = '/home/.local/share/pnpm';
export const BIN_DIR = '/usr/local/bin';
const PAUSES = [1_000, 2_000, 5_000, 10_000];
const TOLD_AFTER = 3;
const DOWN = '.down';

export type Assets = (path: string) => Promise<string>;

export function packageAssets(base: URL = new URL('../../', import.meta.url)): Assets {
  return async (path) => {
    const response = await fetch(new URL(path, base));
    if (!response.ok) throw new Error(`${path}: ${response.status}`);
    return response.text();
  };
}

export interface AttachOptions {
  harness: Harness;
  agents: Agents;
  groups: ProcessGroups;
  env: ExecutionEnv;
  home: string;
  assets?: Assets;
  binDir?: string;
  controlDir?: string;
  sweepEvery?: number;
  alive?: (pid: number) => Promise<boolean>;
  memory?: CliOptions['memory'];
  gelatiere?: CliOptions['gelatiere'];
  freezer?: CliOptions['freezer'];
  models?: CliOptions['models'];
  panel?: CliOptions['panel'];
  webhook?: CliOptions['webhook'];
  sprinkle?: CliOptions['sprinkle'];
  mcp?: (names: readonly string[]) => ToolRegistration[];
  layout?: Layout;
  spools?: Spools;
  agentDir?: string;
}

export interface Spool {
  user: string;
  dir: string;
}

export interface Spools {
  users(): readonly string[];
  open(user: string): Promise<{ env: ExecutionEnv; ended?: Promise<unknown> | undefined }>;
  prepare(spools: readonly Spool[], context: Context): Promise<void>;
}

export interface ScoopsRuntime {
  roles(context: Context): Promise<Roles>;
  plane: ControlPlane;
  close(context: Context): Promise<void>;
}

export interface ScoopsSetup {
  scoops: Scoops;
  choosable: Choosable;
  attach(options: AttachOptions, context: Context): Promise<ScoopsRuntime>;
}

export const COMMANDS = ['agent', 'subagent', 'memory', 'gelatiere', 'freezer', 'models', 'panel'];

export const RETIRED_COMMANDS = ['sprinkle'];

export async function pnpmHomeOf(env: ExecutionEnv, context: Context): Promise<string> {
  let out = '';
  const ran = await env
    .exec(
      'printf %s "$PNPM_HOME"',
      {
        onOutput: (text) => {
          out += text;
        },
      },
      context
    )
    .catch(() => undefined);
  return ran?.ok && ran.value.exitCode === 0 && /^\/\S*$/.test(out) ? out : PNPM_HOME;
}

export interface Installed {
  done: boolean;
  skipped: string[];
}

type Placed = 'theirs' | 'current' | 'stale';

async function placed(
  env: ExecutionEnv,
  path: string,
  script: string,
  context: Context
): Promise<Placed> {
  const found = await env.fileInfo(path, context);
  if (!found.ok) return found.error.code === 'not_found' ? 'stale' : 'theirs';
  if (found.value.kind !== 'file') return 'theirs';
  const read = await env.readTextFile(path, context);
  if (!read.ok || !read.value.includes(PROTOCOL_MARK)) return 'theirs';
  return read.value === script ? 'current' : 'stale';
}

async function install(
  env: ExecutionEnv,
  script: string,
  binDir: string,
  context: Context
): Promise<Installed> {
  const skipped: string[] = [];
  if (!(await env.createDir(binDir, { recursive: true }, context)).ok)
    return { done: false, skipped };
  const ours: string[] = [];
  for (const name of COMMANDS) {
    const path = `${binDir}/${name}`;
    const found = await placed(env, path, script, context);
    if (found === 'theirs') {
      skipped.push(name);
      continue;
    }
    if (found === 'stale' && !(await env.writeFile(path, script, context)).ok)
      return { done: false, skipped };
    ours.push(path);
  }
  if (ours.length) {
    const mode = await env.exec(['chmod', '755', ...ours], undefined, context);
    if (!mode.ok || mode.value.exitCode !== 0) return { done: false, skipped };
  }
  for (const name of RETIRED_COMMANDS) {
    const text = await env.readTextFile(`${binDir}/${name}`, context);
    if (text.ok && text.value.includes(PROTOCOL_MARK))
      await env.remove(`${binDir}/${name}`, { force: true }, context);
  }
  return { done: true, skipped };
}

export async function installCommands(
  env: ExecutionEnv,
  script: string,
  binDir: string,
  context: Context,
  warn: (message: string) => void = (message) => console.warn(message)
): Promise<Installed> {
  const installed = await install(env, script, binDir, context).catch(
    (): Installed => ({ done: false, skipped: [] })
  );
  if (installed.skipped.length) {
    const paths = installed.skipped.map((name) => `${binDir}/${name}`).join(', ');
    warn(`slicc-agent: left ${paths} alone, because it isn't slicc-agent's command`);
  }
  if (installed.done) await retire(env, binDir, context).catch(() => undefined);
  return installed;
}

export async function retire(env: ExecutionEnv, binDir: string, context: Context) {
  const old = `${await pnpmHomeOf(env, context)}/bin`;
  if (old === binDir) return;
  for (const name of [...COMMANDS, ...RETIRED_COMMANDS]) {
    const path = `${old}/${name}`;
    const text = await env.readTextFile(path, context);
    if (text.ok && text.value.includes(PROTOCOL_MARK))
      await env.remove(path, { force: true }, context);
  }
}

function mirror(agents: Agents, env: ExecutionEnv) {
  return async (context: Context) => {
    for (const [id, record] of Object.entries(agents.state().scoops)) {
      const state = record.gone ? 'gone' : live(record) ? 'live' : 'stopped';
      const metadata = {
        handle: record.folder,
        id,
        name: record.name,
        role: record.role,
        cone: record.cone,
        state,
      };
      await env.writeFile(
        `${RUN_DIR}/${record.folder}/metadata.json`,
        `${JSON.stringify(metadata, null, 2)}\n`,
        context
      );
    }
  };
}

function planeOf(
  env: ExecutionEnv,
  cli: ReturnType<typeof createCli>,
  options: AttachOptions,
  context: Context
): ControlPlane {
  const common: PlaneOptions & { dir: string } = {
    ...(options.sweepEvery ? { sweepEvery: options.sweepEvery } : {}),
    mirror: mirror(options.agents, env),
    dir: options.controlDir ?? CONTROL_DIR,
  };
  if (!options.spools) return controlPlane(env, cli, common);
  return spooled(env, cli, options.spools, options.agents, common, context);
}

export function spooled(
  env: ExecutionEnv,
  cli: ReturnType<typeof createCli>,
  spools: Spools,
  agents: Agents,
  options: PlaneOptions & { dir: string },
  context: Context
): ControlPlane {
  const planes = new Map<string, Promise<ControlPlane | undefined>>();
  let off: () => void = () => undefined;
  let chain: Promise<unknown> = Promise.resolve();
  let again: ReturnType<typeof setTimeout> | undefined;
  let tries = 0;
  let closed = false;
  const failed = new Map<string, number>();
  const down = (user: string) => `${options.dir}/${user}${DOWN}`;
  const up = async (user: string) => {
    if (failed.delete(user)) await env.remove(down(user), { force: true }, context);
  };
  const later = () => {
    if (closed || again) return;
    const pause = PAUSES[Math.min(tries, PAUSES.length - 1)];
    tries += 1;
    again = setTimeout(() => {
      again = undefined;
      void sync();
    }, pause);
  };
  const reopen = (user: string, plane: ControlPlane) => async () => {
    if (closed || (await planes.get(user)) !== plane) return;
    planes.delete(user);
    await plane.close(context).catch(() => undefined);
    later();
  };
  const open = async (user: string, prepared: Promise<void>): Promise<ControlPlane | undefined> => {
    const dir = `${options.dir}/${user}`;
    try {
      await prepared;
      const own = user === ROOT_USER ? { env } : await spools.open(user);
      await up(user);
      const plane = controlPlane(own.env, cli, { ...options, dir, user });
      await plane.start(context);
      const left = () => void reopen(user, plane)();
      own.ended?.then(left, left);
      return plane;
    } catch (error) {
      planes.delete(user);
      const times = (failed.get(user) ?? 0) + 1;
      failed.set(user, times);
      if (times === TOLD_AFTER) {
        console.error(`slicc-agent: the commands of ${user} don't work: ${String(error)}`);
        await env.writeFile(down(user), '', context);
      }
      later();
      return undefined;
    }
  };
  const sync = () => {
    const step = async () => {
      const wanted = new Set(spools.users());
      for (const user of [...failed.keys()]) if (!wanted.has(user)) await up(user);
      const fresh = [...wanted].filter((user) => !planes.has(user));
      const prepared = spools.prepare(
        fresh.map((user) => ({ user, dir: `${options.dir}/${user}` })),
        context
      );
      prepared.catch(() => undefined);
      const opening = fresh.map((user) => {
        const opened = open(user, prepared);
        planes.set(user, opened);
        return opened;
      });
      if ((await Promise.all(opening)).every(Boolean)) tries = 0;
      for (const [user, plane] of [...planes])
        if (!wanted.has(user)) {
          planes.delete(user);
          await (await plane)?.close(context).catch(() => undefined);
        }
    };
    chain = chain.then(step, step);
    return chain;
  };
  const all = async () =>
    (await Promise.all(planes.values())).filter((plane): plane is ControlPlane => !!plane);
  return {
    async start() {
      const left = await env.listDir(options.dir, context);
      for (const { name, kind } of left.ok ? left.value : [])
        if (kind === 'file' && name.endsWith(DOWN))
          await env.remove(`${options.dir}/${name}`, { force: true }, context);
      off = agents.onChange(() => void sync());
      await sync();
    },
    async sweep(using) {
      for (const plane of await all()) await plane.sweep(using);
    },
    async close(using) {
      closed = true;
      clearTimeout(again);
      off();
      await chain;
      for (const plane of await all()) await plane.close(using);
      planes.clear();
    },
  };
}

export function setupScoops(
  registry: Registry,
  licks: Licks,
  fileTools: readonly ToolRegistration[] = []
): ScoopsSetup {
  let bind: (host: ScoopsHost) => void = () => undefined;
  const host = new Promise<ScoopsHost>((resolve) => {
    bind = resolve;
  });
  const lookup = () => host;
  const tasks = scoopTasks(lookup);
  const scoops = createScoops(host, () => tasks);
  let cached: Roles = { roles: [], leftOut: [], warnings: [], limits: { ...DEFAULT_LIMITS } };
  let layout = LEGACY;
  registry.install(scoopsExtension(tasks, () => layout));
  const workflows = setupWorkflows(registry);
  return {
    scoops,
    choosable: choosable(fileTools),
    async attach(options, context) {
      const { harness, agents, groups, env, home } = options;
      const assets = options.assets ?? packageAssets();
      layout = options.layout ?? LEGACY;
      bind({
        harness,
        agents,
        licks,
        tools: fileTools,
        groups,
        files: env,
        layout,
        exclude: [workflows.extension],
        ...(options.mcp ? { mcp: options.mcp } : {}),
      });
      const builtin = async () => {
        const out: { path: string; text: string }[] = [];
        for (const name of BUILTIN_ROLES) {
          const path = `packages/vfs-root/agents/${name}.md`;
          out.push({ path: `builtin:${name}`, text: await assets(path) });
        }
        return out;
      };
      const roles = async (using: Context) => {
        cached = await loadRoles(
          {
            files: env,
            builtin,
            dirs: [
              ...(await packageDirs(env, PACKAGE_ROOTS, using)).map((dir) => ({
                source: 'package' as const,
                dir,
              })),
              { source: 'user', dir: `${options.agentDir ?? `${home}/.pi/agent`}/agents` },
            ],
            settingsPath: `${options.agentDir ?? `${home}/.pi/agent`}/settings.json`,
          },
          using
        );
        return cached;
      };
      await roles(context).catch(() => cached);
      const script = await assets('bin/agent').catch(() => undefined);
      if (script) {
        const binDir = options.binDir ?? BIN_DIR;
        await installCommands(env, script, binDir, context);
      }
      const cli = createCli({
        env,
        harness,
        agents,
        scoops,
        roles: () => roles(context),
        ...(options.alive ? { alive: options.alive } : {}),
        ...(options.memory ? { memory: options.memory } : {}),
        ...(options.gelatiere ? { gelatiere: options.gelatiere } : {}),
        ...(options.freezer ? { freezer: options.freezer } : {}),
        ...(options.models ? { models: options.models } : {}),
        layout,
        ...(options.panel ? { panel: options.panel } : {}),
        ...(options.webhook ? { webhook: options.webhook } : {}),
        sprinkle: options.sprinkle,
        workflow: cliCommand(workflows.workflows, layout, env, agents),
        licks,
      });
      workflows.attach({
        harness,
        agents,
        scoops,
        roles,
        env,
        layout,
        engine: workflowEngine(),
        envFor: async (user, using) => (await layout.envFor(user, using)) ?? env,
      });
      const plane = planeOf(env, cli, options, context);
      await plane.start(context);
      return { roles, plane, close: (using) => plane.close(using) };
    },
  };
}

export type { Rewound, Scoops } from './service.ts';
