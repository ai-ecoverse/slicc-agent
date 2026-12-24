import type { Context } from '@earendil-works/chord/context';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import type { AgentsState } from './agents.ts';
import { CONE_PREFIX, homeOf, SCOOP_USER, scoopUser } from './kernel/accounts.ts';
import { quote } from './kernel/env.ts';

export const SCOOPS_ROOT = '/scoops';
export const SESSIONS = { tmp: '/tmp/agent-sessions', durable: '/home/sessions' };
export const ROOT_USER = 'root';
export const AGENT_DIR = '/etc/slicc/agent';
export const ROOT_HOME = '/root';
export const SHARED_DIR = '/var/lib/slicc/agent/shared';

export type Persist = 'tmp' | 'durable';

export interface Layout {
  readonly users: boolean;
  readonly enforced: boolean;
  scoopRoot(folder: string): string;
  workspace(folder: string): string;
  reports(folder: string, cone: string): string;
  sessions(persist: Persist, user: string | null): string;
  homeOf(user: string | null): string;
  envFor(user: string | null, context: Context): Promise<ExecutionEnv | undefined>;
  ownSessions(user: string | null, context: Context): Promise<boolean>;
}

export async function envOf(
  layout: Pick<Layout, 'users' | 'envFor'>,
  root: ExecutionEnv,
  user: string | null,
  context: Context
): Promise<ExecutionEnv> {
  if (!layout.users || !user || user === ROOT_USER) return root;
  const own = await layout.envFor(user, context);
  if (!own) throw new Error(`there is no agent for the kernel user ${user}`);
  return own;
}

export const LEGACY: Layout = {
  users: false,
  enforced: false,
  scoopRoot: (folder) => `${SCOOPS_ROOT}/${folder}`,
  workspace: (folder) => `${SCOOPS_ROOT}/${folder}/workspace`,
  reports: (folder) => `${SCOOPS_ROOT}/${folder}/reports`,
  sessions: (persist) => SESSIONS[persist],
  homeOf: () => '/home',
  envFor: async () => undefined,
  ownSessions: async () => true,
};

export function agentOfUser(state: Readonly<AgentsState>, user: string): string | undefined {
  if (user.startsWith(SCOOP_USER)) {
    const folder = user.slice(SCOOP_USER.length);
    return Object.entries(state.scoops).find(([, record]) => record.folder === folder)?.[0];
  }
  return state.cones[user] || Object.values(state.frozen ?? {}).some((f) => f.cone === user)
    ? `${CONE_PREFIX}${user}`
    : undefined;
}

const KEEP = [
  'mine() { [ ! -L "$1" ] && [ -d "$1" ] && [ "$(stat -c %U -- "$1")" = "$2" ]; }',
  'keep() {',
  '  mine "$1" "$2" && { chmod -- "$3" "$1"; return; }',
  '  if [ -e "$1" ] || [ -L "$1" ]; then mv -T -- "$1" "$1.$(date +%s)-$RANDOM" || return; fi',
  '  mkdir -m 700 -- "$1" && chown -h -- "$2" "$1" && chmod -- "$3" "$1" && mine "$1" "$2"',
  '}',
];

export const sessionsScript = (user?: string): string =>
  [
    ...KEEP,
    [
      `keep ${SESSIONS.tmp} ${ROOT_USER} 755`,
      ...(user ? [`keep ${quote(`${SESSIONS.tmp}/${user}`)} ${quote(user)} 700`] : []),
    ].join(' && '),
  ].join('\n');

export function usersLayout(
  state: () => Readonly<AgentsState>,
  opened: (agentId: string, home: string) => Promise<ExecutionEnv>,
  root: Pick<ExecutionEnv, 'exec'>,
  enforced: boolean
): Layout {
  let line: Promise<unknown> = Promise.resolve();
  const homeOfUser = (user: string | null) =>
    user && user !== ROOT_USER ? homeOf(user) : ROOT_HOME;
  return {
    users: true,
    enforced,
    scoopRoot: (folder) => homeOf(scoopUser(folder)),
    workspace: (folder) => homeOf(scoopUser(folder)),
    reports: (folder, cone) => `${homeOf(cone)}/.slicc/reports/${folder}`,
    sessions: (persist, user) =>
      persist === 'tmp' ? `${SESSIONS.tmp}/${user ?? ROOT_USER}` : `${homeOfUser(user)}/sessions`,
    homeOf: homeOfUser,
    ownSessions(user, context) {
      const script = sessionsScript(user ?? ROOT_USER);
      const next = line.then(async () => {
        const ran = await root.exec(script, undefined, context);
        return ran.ok && ran.value.exitCode === 0;
      });
      line = next.catch(() => undefined);
      return next;
    },
    async envFor(user) {
      if (!user || user === ROOT_USER) return undefined;
      const agentId = agentOfUser(state(), user);
      return agentId ? opened(agentId, homeOf(user)) : undefined;
    },
  };
}
