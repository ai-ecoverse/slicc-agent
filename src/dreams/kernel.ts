import type { Context } from '@earendil-works/chord/context';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import type { UsersMode } from '../kernel/accounts.ts';
import type { KernelClient, KernelFs } from '../kernel/client.ts';
import { type EnvRoute, quote, SliccKernelEnv } from '../kernel/env.ts';
import type { UserClients } from '../kernel/users.ts';
import { ROOT_USER } from '../layout.ts';
import { textHash } from '../memory/origin.ts';

export const DREAM_USER = 'dream-';
export const DREAM_AGENT = 'dream:';
export const DREAM_UMASK = 0o002;
export const DREAM_HOME_MODE = 0o700;
export const SOURCES = 'sources';
export const TEMP = 'tmp';
export const EVERYONE = 'users';

export type Bundle = { root: string; key: string; user: string; home: string; agentId: string };

export type Files = Pick<KernelFs, 'readdir' | 'lstat' | 'readFile' | 'writeFile'>;

export type Shell = Pick<ExecutionEnv, 'exec' | 'readBinaryFile'> & { readonly files?: Files };

export type Ran = { code: number; out: string; err: string; late: boolean };

export interface DreamKernel {
  readonly mode: UsersMode;
  readonly root: Shell;
  readonly users: boolean;
  coneEnv(cone: string): Promise<Shell | undefined>;
  user(
    bundle: Bundle,
    cone: string
  ): Promise<Pick<ExecutionEnv, 'exec' | 'createDir' | 'writeFile'>>;
  open(bundle: Bundle, cone: string): Promise<void>;
  cut(bundle: Bundle): boolean;
  route(bundle: Bundle): Promise<EnvRoute>;
  readerRoute(bundle: Bundle, cone: string): Promise<EnvRoute>;
  drop(bundle: Bundle, cone: string): Promise<void>;
}

export async function bundleOf(root: string): Promise<Bundle> {
  const key = (await textHash(root)).slice(0, 10);
  const user = `${DREAM_USER}${key}`;
  return { root, key, user, home: `/home/${user}`, agentId: `${DREAM_AGENT}${key}` };
}

export async function run(
  shell: Pick<Shell, 'exec'>,
  script: string | string[],
  context: Context,
  timeout = 120
): Promise<Ran> {
  let out = '';
  let err = '';
  const result = await shell.exec(
    script,
    {
      timeout,
      onOutput: (text, _context, info) => {
        if (info.stream === 'stdout') out += text;
        else err += text;
      },
    },
    context
  );
  return {
    code: result.ok ? result.value.exitCode : 1,
    out,
    err: result.ok ? err : result.error.message,
    late: !result.ok && result.error.code === 'timeout',
  };
}

export function ancestors(root: string): string[] {
  const parts = root.split('/').filter(Boolean);
  return parts.slice(0, -1).map((_part, at) => `/${parts.slice(0, at + 1).join('/')}`);
}

export type Problem = { problem: string; kind: string };

export type Reach = { root: string; owner: string } | Problem;

export const SYSTEM_DIRS = [
  '/bin',
  '/boot',
  '/dev',
  '/etc',
  '/lib',
  '/node_modules',
  '/opt',
  '/proc',
  '/root',
  '/sbin',
  '/scoops',
  '/sys',
  '/usr',
  '/var',
  '/.slicc',
];

export function refused(root: string): string | null {
  const depth = root.split('/').filter(Boolean).length;
  if (SYSTEM_DIRS.some((dir) => root === dir || root.startsWith(`${dir}/`)))
    return `${root} is a system folder, not a knowledge base`;
  if (depth < 2 || (root.startsWith('/home/') && depth < 3))
    return `${root} is a home or a top folder; name the bundle's own folder`;
  return null;
}

export async function reach(shell: Shell, root: string, context: Context): Promise<Reach> {
  const real = await run(shell, `realpath -e -- ${quote(root)}`, context);
  const canonical = real.out.trim();
  if (real.code !== 0 || !canonical.startsWith('/'))
    return { problem: `${root} doesn't exist`, kind: 'missing' };
  const wrong = refused(canonical);
  if (wrong) return { problem: wrong, kind: 'place' };
  const { out } = await run(shell, `stat -c '%F\t%U' -- ${quote(canonical)}`, context);
  const [type, owner] = out.trim().split('\t');
  if (type !== 'directory' || !owner)
    return { problem: `${canonical} is not a directory`, kind: 'no folder' };
  return { root: canonical, owner };
}

export function coneProblem(root: string, owner: string, cone: string): string | null {
  if (!root.startsWith(`/home/${cone}/`))
    return `${root} is outside cone ${cone}'s home: a bundle elsewhere must be one the owner lists in dream.bundles`;
  if (owner !== cone) return `${root} belongs to ${owner}, not to cone ${cone}`;
  return null;
}

export async function listedProblem(
  shell: Shell,
  listed: string,
  { root, owner }: { root: string; owner: string },
  context: Context
): Promise<string | null> {
  const paths = [...ancestors(listed), listed].map(quote).join(' ');
  const { code, out } = await run(shell, `stat -c %U -- ${paths}`, context);
  const names = out.split('\n').filter(Boolean);
  if (code !== 0) return `${listed} can't be looked at`;
  const home = /^\/home\/([^/]+)\//.exec(listed)?.[1];
  const other = [...(home ? [home] : []), ...names.filter((name) => name !== ROOT_USER)].find(
    (name) => name !== owner
  );
  if (!other) return null;
  if (root === listed)
    return `${listed} belongs to ${owner}, not to ${other}: give the folder to ${other}, or list a folder of ${other}'s own in dream.bundles`;
  return `${listed} leads to ${root}, which belongs to ${owner}, not to ${other}: list a folder of ${other}'s own in dream.bundles, or ${root} itself if you want dreams there`;
}

export function restoreScript(bundle: Bundle, root: string, owner: string): string {
  return `crontab -r -u ${quote(bundle.user)} 2>/dev/null; rm -rf -- ${quote(`${bundle.home}/${SOURCES}`)} ${quote(`${bundle.home}/${TEMP}`)}; chown -hR --from=${quote(bundle.user)} -- ${quote(owner)} ${quote(root)}`;
}

export async function wikiRoot(shell: Shell | undefined, context: Context): Promise<string | null> {
  if (!shell) return null;
  const read = await run(shell, 'wiki config get root', context).catch(() => undefined);
  const root = read?.code === 0 ? read.out.trim() : '';
  return root.startsWith('/') ? root : null;
}

export async function hasWiki(shell: Pick<Shell, 'exec'>, context: Context): Promise<boolean> {
  const asked = await run(shell, 'wiki okf version', context).catch(() => undefined);
  return asked?.code === 0;
}

export async function wikiFiles(shell: Shell | undefined, context: Context): Promise<string[]> {
  if (!shell) return [];
  const asked = 'printf "%s\\n" ~/.config/wiki/config.json; command -v wiki';
  const found = await run(shell, asked, context).catch(() => undefined);
  return (found?.out ?? '').split('\n').filter((path) => path.startsWith('/'));
}

export function kindOf(error: Error): string {
  if (error instanceof CommandFailed) return 'command';
  const { code } = error as { code?: unknown };
  return typeof code === 'string' ? code : 'error';
}

export class CommandFailed extends Error {
  readonly what: string;

  constructor(what: string, output: string) {
    super(`${what}: ${output.trim()}`);
    this.what = what;
  }
}

export const UNAVAILABLE =
  "SLICC can't cut a dream's programs off from the network now: reload SLICC, and if that doesn't help, this browser can't do it";

export class TimedOut extends CommandFailed {}

export class Unavailable extends Error {
  constructor() {
    super(UNAVAILABLE);
  }
}

export type People = { envOfAgent(agentId: string): Promise<Shell | undefined> };

export function dreamKernel(options: {
  mode: UsersMode;
  root: Shell;
  pool: UserClients | undefined;
  people: People | undefined;
}): DreamKernel {
  const { pool, people } = options;
  const readerOf = (bundle: Bundle) => `${bundle.agentId}:reads`;
  const cut = new Set<string>();
  const users = (): UserClients => {
    if (!pool) throw new Error('this SLICC has no kernel users');
    return pool;
  };
  const asked = <T>(answer: Promise<T>): Promise<T> =>
    answer.catch((error: { code?: unknown }) => {
      throw error.code === 'ENOSYS' ? new Unavailable() : error;
    });
  const working = <T>({ key }: Bundle, answer: Promise<T>): Promise<T> =>
    answer.catch((error: Error) => {
      if (error instanceof Unavailable) cut.add(key);
      throw error;
    });
  const add = async (bundle: Bundle) => {
    const { user: name } = bundle;
    const spec = { name, homeMode: DREAM_HOME_MODE, umask: DREAM_UMASK };
    await asked(users().users.add(spec));
  };
  const leaveGroups = async ({ user }: Bundle) => {
    const { groups } = users();
    const all = await groups.list().catch((error: { code?: unknown }) => {
      if (error.code === 'ENOSYS') return [];
      throw error;
    });
    for (const { name, members } of all)
      if (members.includes(user) && name !== user && name !== EVERYONE)
        await groups.removeMember(name, user);
  };
  const client = async (bundle: Bundle): Promise<KernelClient> =>
    asked(users().client(bundle.agentId, bundle.user));
  const reader = async (bundle: Bundle, cone: string): Promise<KernelClient> =>
    asked(users().client(readerOf(bundle), cone));
  const both = async (bundle: Bundle, cone: string): Promise<KernelClient> => {
    const own = await client(bundle);
    await reader(bundle, cone).catch((error: Error) => {
      if (error instanceof Unavailable) throw error;
    });
    return own;
  };
  return {
    mode: options.mode,
    root: options.root,
    users: pool !== undefined,
    coneEnv: async (cone) => (people ? people.envOfAgent(`cone:${cone}`) : options.root),
    async user(bundle, cone) {
      cut.delete(bundle.key);
      await add(bundle);
      await leaveGroups(bundle);
      await users().drop(bundle.agentId);
      return new SliccKernelEnv(await both(bundle, cone), { cwd: bundle.home });
    },
    async open(bundle, cone) {
      await add(bundle);
      await both(bundle, cone);
    },
    cut: ({ key }) => cut.has(key),
    async route(bundle) {
      const tmp = `${bundle.home}/${TEMP}`;
      const own = await working(bundle, client(bundle));
      return { client: own, home: bundle.home, tmp, secrets: false };
    },
    async readerRoute(bundle, cone) {
      return { client: await working(bundle, reader(bundle, cone)), home: `/home/${cone}` };
    },
    async drop(bundle, cone) {
      await pool?.drop(bundle.agentId);
      await pool?.drop(readerOf(bundle));
      await pool?.groups.removeMember(bundle.user, cone);
    },
  };
}
