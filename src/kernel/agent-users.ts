import type { Context } from '@earendil-works/chord/context';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Agents, AgentsState } from '../agents.ts';
import { FIRST_CONE } from '../agents.ts';
import { IMPORTS_DIR } from '../freezer/paths.ts';
import type { GelatiereAttach } from '../gelatiere/index.ts';
import {
  AGENT_DIR,
  agentOfUser,
  type Layout,
  LEGACY,
  ROOT_HOME,
  ROOT_USER,
  SESSIONS,
  SHARED_DIR,
  sessionsScript,
  usersLayout,
} from '../layout.ts';
import type { LickTarget } from '../licks/lick.ts';
import type { LickDir } from '../licks/sources.ts';
import type { Spool, Spools } from '../scoops/index.ts';
import { CONTROL_DIR } from '../scoops/requests.ts';
import { findScoop } from '../scoops/service.ts';
import type { SkillPeople } from '../skills/index.ts';
import type { SprinklePlace, SprinklesAttach } from '../sprinkles/index.ts';
import {
  type Accounts,
  CONE_PREFIX,
  createAccounts,
  homeOf,
  scoopUser,
  type UsersMode,
  userOf,
  wanted,
} from './accounts.ts';
import type { KernelClient } from './client.ts';
import { type EnvRoute, type EnvTargetLike, HOME, quote, SliccKernelEnv } from './env.ts';
import type { UserClient, UserClients } from './users.ts';

export interface AgentUsers {
  readonly accounts: Accounts;
  readonly layout: Layout;
  readonly spools: Spools;
  readonly people: SkillPeople;
  follow(
    runtimes: readonly {
      reload?(context: Context): Promise<void>;
      reconcile?(context: Context): Promise<void>;
    }[]
  ): void;
  lickDirs(): Promise<LickDir[]>;
  cronUser(target: LickTarget, place: LickDir): string | undefined;
  sprinklePlaces(): SprinklePlace[];
  sprinkles(): Partial<SprinklesAttach>;
  envOfAgent(agentId: string): Promise<SliccKernelEnv | undefined>;
  gelatiere(root: SliccKernelEnv): Promise<Partial<GelatiereAttach>>;
  route(target: EnvTargetLike): Promise<EnvRoute | undefined>;
  start(agents: Agents): Promise<void>;
  close(): void;
}

export function modeOf(client: KernelClient): UsersMode {
  const mode = (client as { users?: unknown }).users;
  return mode === 'report' || mode === 'enforce' ? mode : 'off';
}

export async function missingSupport(
  pool: UserClients | undefined,
  client: KernelClient,
  requested: boolean | undefined
): Promise<string[]> {
  if (!pool) return requested === true ? ['admin (the page passed no KernelSource.users)'] : [];
  const missing: string[] = [];
  if (
    !(await pool.users.list().then(
      () => true,
      () => false
    ))
  )
    missing.push('users');
  if ((client as { users?: unknown }).users === undefined)
    missing.push('the users mode (kernel 1.57)');
  if (
    !(await pool.groups.list().then(
      () => true,
      () => false
    ))
  )
    missing.push('groups and homeMode (kernel 1.60 and KernelSource.groups)');
  return missing;
}

export async function warnSupport(
  pool: UserClients | undefined,
  client: KernelClient,
  requested: boolean | undefined,
  report: (message: string) => void = (message) => console.error(message)
): Promise<void> {
  const missing = await missingSupport(pool, client, requested);
  if (missing.length)
    report(
      `slicc-agent: kernel users were requested, but this kernel or page lacks ${missing.join(', ')}`
    );
}

export function legacyCwd(state: Readonly<AgentsState>, agentId: string, cwd: string): boolean {
  if (cwd === HOME) return true;
  const record = state.scoops[agentId];
  return record !== undefined && cwd === LEGACY.workspace(record.folder);
}

export function spoolScript(user: string, dir: string): string {
  const at = quote(dir);
  const all = `${at}/in ${at}/out ${at}`;
  if (user === ROOT_USER) return `mkdir -p -- ${all} && chmod 700 -- ${all}`;
  const old = quote(`${dir.slice(0, dir.lastIndexOf('/'))}/.old-XXXXXXXX`);
  return [
    `if [ -e ${at} ] || [ -L ${at} ]; then`,
    `  old=$(mktemp -d ${old}) && mv -T -- ${at} "$old/was"; rm -rf -- "$old"`,
    'fi',
    `mkdir -m 700 -- ${at} ${at}/in ${at}/out && chown -h -- ${quote(`${user}:${user}`)} ${all}`,
  ].join('\n');
}

const spoolPaths = (dir: string) => [dir, `${dir}/in`, `${dir}/out`];

export function spoolReady(spool: Spool, found: ReadonlyMap<string, string>): boolean {
  const [dir, ...inner] = spoolPaths(spool.dir);
  const want = `${spool.user}:${spool.user}\t700`;
  return [dir, ...inner].every((path) => found.get(path) === want);
}

async function owners(
  root: SliccKernelEnv,
  paths: readonly string[],
  context: Context
): Promise<Map<string, string>> {
  let out = '';
  await root.exec(
    ['stat', '-c', '%n\t%U:%G\t%a', ...paths],
    {
      onOutput: (text, _context, info) => {
        if (info.stream === 'stdout') out += text;
      },
    },
    context
  );
  const found = new Map<string, string>();
  for (const line of out.split('\n')) {
    const [path, owner, mode, ...rest] = line.split('\t');
    if (path && owner && mode && !rest.length) found.set(path, `${owner}\t${mode}`);
  }
  return found;
}

export async function prepareSpools(
  root: SliccKernelEnv,
  spools: readonly Spool[],
  context: Context
): Promise<void> {
  if (!spools.length) return;
  const found = await owners(
    root,
    spools.flatMap(({ dir }) => spoolPaths(dir)),
    context
  );
  const missing = spools.filter((spool) => !spoolReady(spool, found));
  if (!missing.length) return;
  const parents = new Set(missing.map(({ dir }) => dir.slice(0, dir.lastIndexOf('/'))));
  await root.exec(
    [
      ...[...parents].map((parent) => `mkdir -p -- ${quote(parent)}`),
      ...missing.map(({ user, dir }) => spoolScript(user, dir)),
    ].join('\n'),
    undefined,
    context
  );
}

const SPOOL_NAME = /^(?:cone-\d+|scoop-.+)$/s;

export function clearScript(users: readonly string[]): string {
  return users
    .map((user) => quote(`${CONTROL_DIR}/${user}`))
    .map((at) => `if [ -L ${at} ] || [ -d ${at} ]; then rm -rf -- ${at}; fi`)
    .join('\n');
}

export function emptySessionsScript(user: string): string {
  const { tmp } = SESSIONS;
  return `if [ ! -L ${tmp} ] && [ "$(stat -c %U -- ${tmp})" = ${ROOT_USER} ]; then rmdir -- ${quote(`${tmp}/${user}`)}; fi`;
}

export function agentUsers(
  pool: UserClients,
  client: KernelClient,
  root: SliccKernelEnv,
  agents: () => Agents | undefined
): AgentUsers {
  const mode = modeOf(client);
  const state = () => agents()?.state() ?? { cones: {}, active: 'cone', next: 2, scoops: {} };
  let line: Promise<unknown> = Promise.resolve();
  const inLine = <T>(run: () => Promise<T>): Promise<T> => {
    const next = line.then(run);
    line = next.catch(() => undefined);
    return next;
  };
  const without = async (names: readonly string[]) => {
    const listed = await pool.users.list();
    const kept = new Set([ROOT_USER, ...listed.map(({ name }) => name)]);
    for (const { spec } of wanted(state())) kept.add(spec.name);
    return names.filter((name) => !kept.has(name));
  };
  const retired = (user: string) =>
    inLine(async () => {
      if (!(await without([user])).length) return;
      const script = `${clearScript([user])}\n${emptySessionsScript(user)}`;
      await root.exec(script, undefined, BACKGROUND_CONTEXT);
    }).catch(() => undefined);
  const clearLeftovers = () =>
    inLine(async () => {
      const found = await root.listDir(CONTROL_DIR, BACKGROUND_CONTEXT);
      const names = found.ok ? found.value.map(({ name }) => name) : [];
      const gone = await without(names.filter((name) => SPOOL_NAME.test(name)));
      if (gone.length) await root.exec(clearScript(gone), undefined, BACKGROUND_CONTEXT);
    }).catch(() => undefined);
  const accounts = createAccounts(pool, agents, mode, pool.groups, undefined, retired);
  const envOf = async (agentId: string, home: string) =>
    new SliccKernelEnv(await accounts.client(agentId), { cwd: home });
  const placing = {
    exec: root.exec.bind(root),
    lstat: (path: string) => client.fs.lstat(path),
    uidOf: async (user: string) => (await pool.users.list()).find(({ name }) => name === user)?.uid,
  };
  const layout = usersLayout(state, envOf, placing, mode === 'enforce');
  let ready: () => void = () => undefined;
  const started = new Promise<void>((resolve) => {
    ready = resolve;
  });
  let off: () => void = () => undefined;
  const homes = () => wanted(state()).map((entry) => homeOf(entry.spec.name));
  const listeners = new Set<() => void>();
  let known = '';
  const changed = () => {
    const key = homes().join('\n');
    if (key === known) return;
    known = key;
    for (const listener of listeners) listener();
  };
  return {
    accounts,
    layout,
    people: {
      homes,
      homeOfAgent(agentId) {
        return accounts.home(agentId) ?? accounts.home(`${CONE_PREFIX}${agentId}`);
      },
      homeOf(conversationId) {
        const agentId = accounts.agentOf(conversationId);
        return agentId ? accounts.home(agentId) : undefined;
      },
      async envOf(at) {
        const user = wanted(state()).find((entry) => homeOf(entry.spec.name) === at);
        return user ? envOf(user.agentId, at).catch(() => undefined) : undefined;
      },
    },
    sprinklePlaces() {
      return wanted(state())
        .filter((entry) => !entry.cone)
        .map((entry) => ({ dir: `${homeOf(entry.spec.name)}/sprinkles`, cone: entry.spec.name }));
    },
    sprinkles() {
      return {
        places: () => this.sprinklePlaces(),
        envOf: (agentId: string) => this.envOfAgent(agentId),
        homeOf: (agentId: string) => accounts.home(agentId),
        shared: SHARED_DIR,
        kernelOf: async (agentId: string) => {
          const user = userOf(state(), agentId);
          const client = user ? await accounts.client(agentId).catch(() => undefined) : undefined;
          return client && user ? { client, user } : undefined;
        },
      };
    },
    async envOfAgent(agentId) {
      const home = accounts.home(agentId);
      return home ? envOf(agentId, home).catch(() => undefined) : undefined;
    },
    async gelatiere(root) {
      const first = `${CONE_PREFIX}${FIRST_CONE}`;
      const files = await this.envOfAgent(first);
      if (!files)
        console.warn(
          `slicc-agent: can't resolve the environment of ${FIRST_CONE}, so gelatiere won't write its procedure`
        );
      return {
        home: homeOf(FIRST_CONE),
        profile: SHARED_DIR,
        shared: SHARED_DIR,
        files: files ?? null,
        as: async (caller) => {
          if (!caller) return { env: root, home: ROOT_HOME };
          const env = await this.envOfAgent(caller);
          const home = accounts.home(caller);
          return env && home ? { env, home } : undefined;
        },
        cronUser: async (folder) => {
          await this.envOfAgent(`scoop:${folder}`);
          return scoopUser(folder);
        },
      };
    },
    async lickDirs() {
      const cones = wanted(state()).filter((entry) => !entry.cone);
      const out: LickDir[] = [{ dir: `${ROOT_HOME}/.slicc`, home: ROOT_HOME, cone: null }];
      for (const entry of cones) {
        const home = homeOf(entry.spec.name);
        const env = await envOf(entry.agentId, home).catch(() => {
          console.warn(
            `slicc-agent: can't resolve the environment of ${entry.spec.name}, so its crontab file, watches and webhooks don't run`
          );
          return undefined;
        });
        out.push({ dir: `${home}/.slicc`, home, cone: entry.spec.name, ...(env ? { env } : {}) });
      }
      return out;
    },
    cronUser(target, place) {
      if (!target.startsWith('scoop:')) return undefined;
      const found = findScoop(state(), target, place.cone);
      return found ? scoopUser(found[1].folder) : undefined;
    },
    follow(runtimes) {
      listeners.add(() => {
        for (const runtime of runtimes)
          void (runtime.reconcile ?? runtime.reload)
            ?.call(runtime, BACKGROUND_CONTEXT)
            .catch(() => undefined);
      });
    },
    spools: {
      users: () => [ROOT_USER, ...wanted(state()).map((entry) => entry.spec.name)],
      prepare: (spools, context) => inLine(() => prepareSpools(root, spools, context)),
      async open(user) {
        const agentId = agentOfUser(state(), user);
        if (!agentId) throw new Error(`there is no agent for ${user}`);
        const own: UserClient = await accounts.client(agentId);
        if (agentId.startsWith(CONE_PREFIX))
          void layout.ownSessions(user, BACKGROUND_CONTEXT).catch(() => undefined);
        return { env: new SliccKernelEnv(own, { cwd: homeOf(user) }), ended: own.closed };
      },
    },
    async route(target) {
      await started;
      const agentId = accounts.agentOf(target.conversationId);
      const home = agentId ? accounts.home(agentId) : undefined;
      if (!agentId || !home) return undefined;
      const legacy = target.cwd !== undefined && legacyCwd(state(), agentId, target.cwd);
      return { client: await accounts.client(agentId), home, ...(legacy ? { cwd: home } : {}) };
    },
    async start(opened) {
      await root.exec(
        `mkdir -p ${AGENT_DIR} ${SHARED_DIR} ${IMPORTS_DIR} && chmod 755 ${AGENT_DIR} && chmod 700 ${SHARED_DIR} ${IMPORTS_DIR}\n${sessionsScript(ROOT_USER)}`,
        undefined,
        BACKGROUND_CONTEXT
      );
      await accounts.boot();
      void clearLeftovers();
      known = homes().join('\n');
      off = opened.onChange(() => {
        void accounts.reconcile();
        changed();
      });
      ready();
    },
    close() {
      off();
    },
  };
}
