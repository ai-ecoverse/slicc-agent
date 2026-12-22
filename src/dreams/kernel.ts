import type { Context } from '@earendil-works/chord/context';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import type { UsersMode } from '../kernel/accounts.ts';
import type { KernelClient } from '../kernel/client.ts';
import { type EnvRoute, quote, SliccKernelEnv } from '../kernel/env.ts';
import type { UserClients } from '../kernel/users.ts';
import { textHash } from '../memory/origin.ts';

export const DREAM_USER = 'dream-';
export const DREAM_AGENT = 'dream:';
export const DREAM_UMASK = 0o002;
export const DREAM_HOME_MODE = 0o700;
export const SOURCES = 'sources';
export const TEMP = 'tmp';
export const SHARED_GROUPS = new Set(['root', 'sudo', 'users', 'nogroup', 'wheel', 'adm']);

export type Bundle = { root: string; key: string; user: string; home: string; agentId: string };

export type Shell = Pick<ExecutionEnv, 'exec'>;

export type Ran = { code: number; out: string; err: string };

export interface DreamKernel {
  readonly mode: UsersMode;
  readonly root: Shell;
  readonly users: boolean;
  coneEnv(cone: string): Promise<Shell | undefined>;
  user(
    bundle: Bundle,
    leaves: readonly string[]
  ): Promise<Pick<ExecutionEnv, 'createDir' | 'writeFile'>>;
  letIn(bundle: Bundle, users: readonly string[]): Promise<void>;
  route(bundle: Bundle): Promise<EnvRoute>;
  coneRoute(cone: string): Promise<EnvRoute>;
  readerRoute(bundle: Bundle, cone: string): Promise<EnvRoute>;
  reader(bundle: Bundle, cone: string): Promise<Shell>;
  drop(bundle: Bundle): Promise<void>;
}

export async function bundleOf(root: string): Promise<Bundle> {
  const key = (await textHash(root)).slice(0, 10);
  const user = `${DREAM_USER}${key}`;
  return { root, key, user, home: `/home/${user}`, agentId: `${DREAM_AGENT}${key}` };
}

export async function run(
  shell: Shell,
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
  };
}

export function ancestors(root: string): string[] {
  const parts = root.split('/').filter(Boolean);
  return parts.slice(0, -1).map((_part, at) => `/${parts.slice(0, at + 1).join('/')}`);
}

export type Reach = { root: string; owner: string; groups: string[] } | { problem: string };

type Stat = { type: string; owner: string; group: string; mode: number };

function stats(text: string): Map<string, Stat> {
  const found = new Map<string, Stat>();
  for (const line of text.split('\n')) {
    const [path, type, owner, group, mode, ...rest] = line.split('\t');
    if (path && type && owner && group && mode && !rest.length)
      found.set(path, { type, owner, group, mode: Number.parseInt(mode, 8) });
  }
  return found;
}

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

export function reachOf(root: string, text: string, copied = false): Reach {
  const wrong = refused(root);
  if (wrong) return { problem: wrong };
  const found = stats(text);
  const top = found.get(root);
  if (top?.type !== 'directory') return { problem: `${root} is not a directory` };
  if (copied) return { root, owner: top.owner, groups: [] };
  const groups = new Set<string>();
  for (const dir of ancestors(root)) {
    const stat = found.get(dir);
    if (!stat) return { problem: `${dir} can't be read` };
    if (stat.mode & 0o001) continue;
    if (stat.mode & 0o010 && !SHARED_GROUPS.has(stat.group)) {
      groups.add(stat.group);
      continue;
    }
    return {
      problem: `${dir} (${stat.owner}:${stat.group}, ${stat.mode.toString(8)}) lets nobody else through, so the dream's user can't reach ${root}`,
    };
  }
  return { root, owner: top.owner, groups: [...groups].sort() };
}

export async function reach(
  shell: Shell,
  root: string,
  context: Context,
  copied: (canonical: string) => Promise<boolean> = async () => false
): Promise<Reach> {
  const real = await run(shell, `realpath -e -- ${quote(root)}`, context);
  const canonical = real.out.trim();
  if (real.code !== 0 || !canonical.startsWith('/')) return { problem: `${root} doesn't exist` };
  const listed = await run(
    shell,
    `stat -c '%n\t%F\t%U\t%G\t%a' -- ${[canonical, ...ancestors(canonical)].map(quote).join(' ')}`,
    context
  );
  return reachOf(canonical, listed.out, await copied(canonical));
}

export function grantScript(bundle: Bundle, root: string): string {
  return `chgrp -hR -- ${quote(bundle.user)} ${quote(root)} && chmod -R g+rwX -- ${quote(root)}`;
}

export function coneProblem(root: string, owner: string, cone: string): string | null {
  if (!root.startsWith(`/home/${cone}/`))
    return `${root} is outside cone ${cone}'s home: a bundle elsewhere must be one the owner lists in dream.bundles`;
  if (owner !== cone) return `${root} belongs to ${owner}, not to cone ${cone}`;
  return null;
}

export function coneGrantScripts(bundle: Bundle, root: string, cone: string) {
  return {
    root: `chown -hR --from=${quote(cone)} -- ${quote(`:${bundle.user}`)} ${quote(root)}`,
    cone: `chmod -R g+rwX -- ${quote(root)} 2>/dev/null; exit 0`,
  };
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

export type People = { envOfAgent(agentId: string): Promise<Shell | undefined> };

export function dreamKernel(options: {
  mode: UsersMode;
  root: Shell;
  pool: UserClients | undefined;
  people: People | undefined;
}): DreamKernel {
  const { pool, people } = options;
  const readerOf = (bundle: Bundle) => `${bundle.agentId}:reads`;
  const readerRoute = async (bundle: Bundle, cone: string): Promise<EnvRoute> => {
    if (!pool) throw new Error('this SLICC has no kernel users');
    return { client: await pool.client(readerOf(bundle), cone), home: `/home/${cone}` };
  };
  const client = async (bundle: Bundle): Promise<KernelClient> => {
    if (!pool) throw new Error('this SLICC has no kernel users');
    return pool.client(bundle.agentId, bundle.user);
  };
  return {
    mode: options.mode,
    root: options.root,
    users: pool !== undefined,
    coneEnv: async (cone) => (people ? people.envOfAgent(`cone:${cone}`) : options.root),
    async user(bundle, leaves) {
      if (!pool) throw new Error('this SLICC has no kernel users');
      await pool.users.add({
        name: bundle.user,
        homeMode: DREAM_HOME_MODE,
        umask: DREAM_UMASK,
      });
      for (const group of leaves) await pool.groups.removeMember(group, bundle.user);
      await pool.drop(bundle.agentId);
      return new SliccKernelEnv(await client(bundle), { cwd: bundle.home });
    },
    async letIn(bundle, users) {
      if (!pool) throw new Error('this SLICC has no kernel users');
      await pool.drop(readerOf(bundle));
      const groups = await pool.groups.list().catch((error: Error & { code?: string }) => {
        if (error.code === 'ENOSYS') return null;
        throw error;
      });
      if (!groups) return;
      const group = groups.find(({ name }) => name === bundle.user);
      for (const member of group?.members ?? [])
        if (!users.includes(member)) await pool.groups.removeMember(bundle.user, member);
      for (const user of users) await pool.groups.addMember(bundle.user, user);
    },
    async route(bundle) {
      return { client: await client(bundle), home: bundle.home, tmp: `${bundle.home}/${TEMP}` };
    },
    async coneRoute(cone) {
      if (!pool) throw new Error('this SLICC has no kernel users');
      return { client: await pool.client(`cone:${cone}`, cone), home: `/home/${cone}` };
    },
    readerRoute,
    async reader(bundle, cone) {
      const { client: as, home } = await readerRoute(bundle, cone);
      return new SliccKernelEnv(as, { cwd: home });
    },
    async drop(bundle) {
      await pool?.drop(bundle.agentId);
    },
  };
}
