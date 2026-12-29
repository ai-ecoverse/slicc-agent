import { awaitWithContext, BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { ConversationId, Harness } from '@earendil-works/pi-durable';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { TOOL_SEARCH_TOOL_NAME } from '@earendil-works/pi-durable/tool-search';
import { CODEMODE } from '../codemode/index.ts';
import { mcpTool } from '../dreams/allow.ts';
import { within as inside } from '../dreams/paths.ts';
import { opens } from '../files/opens.ts';
import type { UsersMode } from '../kernel/accounts.ts';
import type { KernelClient } from '../kernel/client.ts';
import { type EnvRoute, type EnvTargetLike, SliccKernelEnv } from '../kernel/env.ts';
import type { KernelUser, Limits, UserClient, UserClients } from '../kernel/users.ts';
import type { Scrub } from '../secrets/scrub.ts';
import { createState, type State } from '../state.ts';
import {
  type Account,
  accountNamed,
  accountOf,
  ENDED,
  isGuest,
  NEEDED,
  NO_NETWORK,
  READS,
  readSeat,
  rooted,
  SEATS_DIR,
  specOf,
  takenText,
  toolsText,
  WORK,
  writeSeat,
} from './account.ts';
import { leftBehind, ownedBy, START_MS, stopPrograms, within } from './clean-up.ts';
import { closeScript } from './closing.ts';
import {
  type Asked,
  isLinked,
  isOwners,
  LINKED,
  MISSING,
  type OpenFile,
  onlyFile,
  placed,
  problemOf,
  realOf,
  refusing,
} from './files.ts';
import type { Possible } from './free.ts';
import { GATE_REASONS, runTaints, workOf } from './guard.ts';
import { countingPrograms, possibilities, TOO_MANY } from './limits.ts';
import { type Opening, openingOf } from './opening.ts';
import { guestRuns } from './runs.ts';
import { GuestsDoc, liveSeat, type SeatRecord, seatIn } from './seats.ts';

export type Route = (
  target: EnvTargetLike,
  context?: Context
) => ExecutionEnv | Promise<ExecutionEnv>;

type Seat = Pick<SeatRecord, 'id' | 'agentId' | 'expiresAt'>;

export type Described = {
  copies(seat: Pick<Seat, 'id'>, home: string): Promise<string>;
  taken(seat: Pick<Seat, 'id'>): Promise<readonly string[]>;
  told(seat: Pick<Seat, 'id'>, names: readonly string[]): Promise<void>;
};

export type Paused = Readonly<Record<string, string>>;

export type Watched = (seat: string, what: 'quiet' | 'programs') => void;

export interface GuestAccounts extends Omit<Opening, 'quieted'> {
  readonly possible: Pick<ReturnType<typeof possibilities>, 'general' | 'seats'>;
  possibleFor(seat: Pick<Seat, 'id'>): Promise<Possible>;
  onPrograms(listener: Watched): () => void;
  goOn(seat: Pick<Seat, 'id'>): void;
  readonly active: boolean;
  readonly paused: State<Paused>;
  environment(owners: Route, guests: (route: EnvRoute) => Route): Route;
  refusal(seat: Seat, tool: string, context: Context): Promise<string | undefined>;
  asked(seat: Seat, path: unknown, context: Context): Promise<Asked | { why: string } | undefined>;
  file: OpenFile;
  told(seat: Seat): Promise<string | undefined>;
  describe(copies: Described): void;
  takenBack(seat: Seat): Promise<{ names: readonly string[]; text: string }>;
  toldBack(seat: Pick<Seat, 'id'>, names: readonly string[]): Promise<void>;
  taken(seat: string, others: readonly string[]): Promise<boolean>;
  rest(seat: Seat): Promise<void>;
  aside<T>(seat: Pick<Seat, 'id'>, work: () => Promise<T>): Promise<T>;
  busy(seat: Pick<Seat, 'id'>): boolean;
  inside(seat: Seat): Promise<KernelClient>;
  ending(seat: Seat, context: Context): Promise<void>;
  ended(seat: Seat, context: Context): Promise<void>;
  begin(seats: readonly SeatRecord[], context: Context): Promise<string[]>;
}

export interface GuestAccountsOptions {
  mode: UsersMode;
  pool: UserClients | undefined;
  client: KernelClient;
  root: SliccKernelEnv;
  harness: Promise<Pick<Harness, 'snapshot' | 'submission' | 'watchDoc'>>;
  scrub: Scrub;
  now?: () => number;
  countMs?: number | undefined;
}

const over = ({ expiresAt }: Pick<Seat, 'expiresAt'>, at: number): boolean =>
  expiresAt !== null && expiresAt <= at;

const TOOLS = new Set(['bash', 'read', 'write', 'edit', CODEMODE, TOOL_SEARCH_TOOL_NAME]);
const OLD = new Set(['EPERM', 'ENOSYS']);

type Opened = (account: Account) => [string, string, Limits];
type Homed = Account & { home: string };
type Connected = { account: Homed; client: UserClient };

class Refused extends Error {}

function reasonOf(error: unknown): string | undefined {
  const { code, message } = error as { code?: string; message: string };
  if (error instanceof Refused) return message;
  if (code === 'ESTALE') return GATE_REASONS.ended;
  return code && OLD.has(code) ? GATE_REASONS.outdated : undefined;
}

function pausing() {
  const paused = createState<Paused>({});
  const halted = new Map<string, string>();
  const pause = (id: string, why = halted.get(id)) => {
    if (paused.value[id] === why) return;
    const { [id]: _, ...others } = paused.value;
    paused.replace(BACKGROUND_CONTEXT, why === undefined ? others : { ...others, [id]: why });
  };
  const why = (id: string, error: unknown, context: Context): string => {
    if (context.abortSignal?.aborted) throw error;
    const reason = reasonOf(error);
    if (reason === undefined) pause(id, (error as Error).message);
    return reason ?? GATE_REASONS.paused;
  };
  return {
    paused,
    pause,
    why,
    halt(id: string, reason: string) {
      halted.set(id, reason);
      pause(id);
    },
    resume(id: string): string | undefined {
      const reason = halted.get(id);
      halted.delete(id);
      return reason;
    },
    goOn({ id }: { id: string }) {
      if (halted.delete(id)) pause(id);
    },
  };
}

async function rested(rests: Map<string, Promise<unknown>>, key: string) {
  let known: Promise<unknown> | undefined;
  while (known !== rests.get(key)) {
    known = rests.get(key);
    await known;
  }
}

type Stop = (account: Account) => Promise<unknown>;

function settingAside(
  rests: Map<string, Promise<unknown>>,
  closed: Stop,
  sweep: Stop
): Pick<GuestAccounts, 'aside' | 'busy'> & { swept(seat: Pick<Seat, 'id'>): Promise<void> } {
  const waiting = new Map<string, number>();
  const count = (id: string, by: number) => waiting.set(id, (waiting.get(id) ?? 0) + by);
  const stop = async (account: Account) => {
    await closed(account);
    await sweep(account);
  };
  const after = async <T>(seat: Pick<Seat, 'id'>, first: Stop, work: () => Promise<T>, by = 1) => {
    count(seat.id, by);
    const account = await accountOf(seat.id);
    const before = Promise.resolve(rests.get(account.key));
    const going = before
      .then(() => first(account))
      .then(work)
      .finally(() => count(seat.id, -by));
    rests.set(
      account.key,
      going.catch(() => undefined)
    );
    return going;
  };
  return {
    busy: ({ id }) => (waiting.get(id) ?? 0) > 0,
    aside: (seat, work) => after(seat, stop, work),
    swept: (seat) => after(seat, sweep, async () => undefined, 0),
  };
}

function telling() {
  const listeners = new Set<Watched>();
  return {
    onPrograms(listener: Watched) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    tell: (seat: string, what: Parameters<Watched>[1]) => {
      for (const listener of listeners) listener(seat, what);
    },
  };
}

interface WatchedOptions extends Pick<GuestAccountsOptions, 'client' | 'countMs'> {
  users: UserClients;
  mounts(context: Context): Promise<string>;
  named(account: Account): Promise<KernelUser[]>;
  halt(seat: string, why: string): void;
}

function watched({ users, client, mounts, named, halt, countMs }: WatchedOptions) {
  const { onPrograms, tell } = telling();
  const { inGeneral, forSeat, ...possible } = possibilities({
    users,
    fs: client.fs,
    mounts: () => mounts(BACKGROUND_CONTEXT),
    offline: NO_NETWORK,
  });
  const programs = countingPrograms({
    client,
    everyMs: countMs,
    userOf: async (seat) => (await named(await accountOf(seat)))[0],
    quiet: (seat) => tell(seat, 'quiet'),
    tooMany(seat) {
      halt(seat, TOO_MANY);
      tell(seat, 'programs');
    },
  });
  const possibleFor = async ({ id }: Pick<Seat, 'id'>) => forSeat(id, (await accountOf(id)).user);
  return { programs, inGeneral, telling: { possible, possibleFor, onPrograms } };
}

function describing(homeOf: (seat: Seat) => Promise<string>) {
  let copies: Described | undefined;
  const takenBack = async (seat: Seat) => {
    const names = (await copies?.taken(seat).catch(() => [])) ?? [];
    return { names, text: names.length ? takenText(names, await homeOf(seat)) : '' };
  };
  return {
    describe(next: Described) {
      copies = next;
    },
    takenBack,
    toldBack: async (seat: Pick<Seat, 'id'>, names: readonly string[]) => copies?.told(seat, names),
    async described(seat: Seat, home: string): Promise<string> {
      const { names, text } = await takenBack(seat);
      if (names.length) await copies?.told(seat, names).catch(() => undefined);
      const there = (await copies?.copies(seat, home).catch(() => '')) ?? '';
      return [text, there].filter(Boolean).join(' ');
    },
  };
}

function preparing(
  root: SliccKernelEnv,
  pool: Pick<UserClients, 'users'>,
  {
    has,
    pause,
    now,
  }: { has(name: string): Promise<boolean>; pause(id: string, why: string): void; now(): number }
) {
  return async (seat: Seat, account: Account): Promise<string> => {
    for (const [name, help] of Object.entries(NEEDED)) {
      if (await has(name)) continue;
      pause(seat.id, help);
      throw new Refused(GATE_REASONS.outdated);
    }
    const kept = await readSeat(root, account, BACKGROUND_CONTEXT);
    if (kept && over(kept, now())) throw new Refused(GATE_REASONS.ended);
    const { agentId: cone, expiresAt } = seat;
    if (!kept) await writeSeat(root, account, { cone, expiresAt }, BACKGROUND_CONTEXT);
    return (await pool.users.add(specOf(account))).home;
  };
}

async function sameKey(seat: string, others: readonly string[]): Promise<boolean> {
  const { key } = await accountOf(seat);
  const keys = await Promise.all(others.map(async (other) => (await accountOf(other)).key));
  return keys.includes(key);
}

async function restore(
  root: SliccKernelEnv,
  seats: readonly SeatRecord[],
  at: number,
  context: Context
): Promise<{ kept: Set<string>; closing: string[] }> {
  const closing: string[] = [];
  const kept = new Set<string>();
  for (const seat of seats) {
    const account = await accountOf(seat.id);
    const live = liveSeat(seat, at);
    const file = await readSeat(root, account, context);
    const past = file !== undefined && over(file, at);
    const { agentId: cone, expiresAt } = seat;
    if (live && !past) {
      kept.add(account.user);
      if (!file) await writeSeat(root, account, { cone, expiresAt }, context);
    } else if (live) closing.push(seat.id);
    else if (file && !past) await writeSeat(root, account, { ...ENDED, cone }, context);
  }
  return { kept, closing };
}

type Starting = (seats: readonly SeatRecord[], context: Context) => Promise<string[]>;

function onceStarted(start: Starting, seats: (context: Context) => Promise<SeatRecord[]>) {
  const tried = Promise.withResolvers<void>();
  let started = false;
  let again: Promise<unknown> | undefined;
  const run: Starting = async (records, context) => {
    const ids = await within(START_MS, context, (using) => start(records, using));
    started = true;
    return ids;
  };
  return {
    begin: (records: readonly SeatRecord[], context: Context) =>
      run(records, context).finally(tried.resolve),
    async begun() {
      await tried.promise;
      if (started) return;
      again ??= seats(BACKGROUND_CONTEXT)
        .then((records) => run(records, BACKGROUND_CONTEXT))
        .finally(() => {
          again = undefined;
        });
      await again;
    },
  };
}

const field = (text: string): string =>
  (text || 'none').replace(
    /[\s\\]/g,
    (one) => `\\${one.charCodeAt(0).toString(8).padStart(3, '0')}`
  );

async function mountTable(
  client: Pick<KernelClient, 'mounts'>,
  root: Parameters<typeof rooted>[0],
  context: Context
): Promise<string> {
  const mounts = await client.mounts?.().catch(() => undefined);
  if (!mounts) return rooted(root, 'cat /proc/mounts', context);
  return mounts
    .map(({ source, target, type, state = 'ok' }) =>
      [field(source), field(target), type, state].join(' ')
    )
    .join('\n');
}

const rootSide = (client: Pick<KernelClient, 'mounts'>, root: SliccKernelEnv) => ({
  mounts: (context: Context) => mountTable(client, root, context),
  close: (home: string, key: string) =>
    rooted(root, closeScript(home, `${SEATS_DIR}/${key}.closed`), BACKGROUND_CONTEXT),
});

interface ReadingOptions extends Pick<Opening, 'around'> {
  homeOf(seat: Seat): Promise<string>;
  reads(seat: Seat, context: Context): Promise<Connected>;
  mounts(context: Context): Promise<string>;
  whyNot(id: string, error: unknown, context: Context): string;
  seatsIn(context: Context): Promise<Record<string, SeatRecord>>;
  now(): number;
  scrub: Scrub;
}

function reading(options: ReadingOptions): Pick<GuestAccounts, 'asked' | 'file'> {
  const { homeOf, reads, mounts, whyNot, seatsIn, now, scrub, around } = options;
  return {
    async asked(seat, raw, context) {
      try {
        const home = await homeOf(seat);
        const given = placed(raw, home);
        const table = await mounts(context);
        if (isLinked(given, table)) return { why: LINKED };
        if (inside(given, home)) return undefined;
        const { client: reader } = await reads(seat, context);
        const path = await opens('read', given, new SliccKernelEnv(reader, { cwd: home }), context);
        if (isLinked(path, table)) return { why: LINKED };
        if (!isOwners(path, home)) return undefined;
        return { path, real: await realOf(reader.fs, path) };
      } catch (error) {
        return { why: whyNot(seat.id, error, context) };
      }
    },
    async file({ seat: id, real }, context) {
      try {
        const seat = seatIn(await seatsIn(context), id);
        if (!seat || !liveSeat(seat, now())) return { why: GATE_REASONS.ended };
        if (real === null) return { why: MISSING };
        const { account, client: reader } = await reads(seat, context);
        const why = await problemOf(reader.fs, real, await around(context));
        if (why) return { why };
        const env = new SliccKernelEnv(reader, { cwd: account.home, scrub });
        return { env: onlyFile(env, real), path: real };
      } catch (error) {
        return { why: whyNot(id, error, context) };
      }
    },
  };
}

export function guestAccounts(options: GuestAccountsOptions): GuestAccounts {
  const { pool, root, client } = options;
  const now = options.now ?? Date.now;
  const active = options.mode === 'enforce' && pool !== undefined;
  const users = pool as UserClients;
  const ready = new Map<string, Promise<string>>();
  const gone = new Set<string>();
  const rests = new Map<string, Promise<unknown>>();
  const { paused, pause, why: whyNot, halt, resume, goOn } = pausing();
  const has = (name: string) => users.supports(name).catch(() => false);
  const asRoot = rootSide(client, root);
  const prepare = preparing(root, users, { has, pause, now });
  const prepared = async (seat: Seat): Promise<Homed> => {
    await begun();
    const account = await accountOf(seat.id);
    if (gone.has(account.key)) throw new Refused(GATE_REASONS.ended);
    const known = ready.get(account.key) ?? prepare(seat, account);
    ready.set(account.key, known);
    const home = await known.catch((error: unknown) => {
      if (ready.get(account.key) === known) ready.delete(account.key);
      throw error;
    });
    return { ...account, home };
  };
  const homeOf = async (seat: Seat) => (await prepared(seat)).home;
  const { described, ...news } = describing(homeOf);
  const connect = async (seat: Seat, open: Opened): Promise<Connected> => {
    const account = await prepared(seat);
    await rested(rests, account.key);
    const [agentId, user, limits] = open(account);
    const made = await users.client(agentId, user, limits);
    pause(seat.id);
    if (limits.spawn !== false) programs.watch(seat.id);
    if (!gone.has(account.key)) return { account, client: made };
    await users.drop(agentId);
    throw new Refused(GATE_REASONS.ended);
  };
  const connected = (seat: Seat, context: Context, open: Opened) =>
    awaitWithContext(connect(seat, open), context);
  const work = (seat: Seat, context: Context) =>
    connected(seat, context, ({ work: id, user }) => [id, user, WORK]);
  const reads = (seat: Seat, context: Context) =>
    connected(seat, context, ({ reads: id }) => [id, seat.agentId, READS]);
  const closed = ({ work: id, reads: other }: Account) =>
    Promise.allSettled([users.drop(id), users.drop(other)]);
  const named = async ({ user }: Account) =>
    (await users.users.list()).filter(({ name }) => name === user);
  const { countMs } = options;
  const watching = watched({ users, client, mounts: asRoot.mounts, named, halt, countMs });
  const { programs, inGeneral } = watching;
  const { swept, ...apart } = settingAside(rests, closed, async (account) => {
    const own = await named(account);
    if (own.length) await stopPrograms(client, ownedBy(own), BACKGROUND_CONTEXT);
  });
  const leave = async (leaving: readonly KernelUser[], context: Context) => {
    const run = (script: string, using: Context) => rooted(root, script, using);
    await leftBehind({ client, run }, leaving, context);
    quieted(leaving);
  };
  const seatsIn = async (context: Context) =>
    (await (await options.harness).snapshot(GuestsDoc, context))?.seats ?? {};
  const runs = guestRuns(options.harness, swept);
  const { quieted, ...opening } = openingOf({
    active,
    root: client,
    users,
    ...asRoot,
    ended: (seat, key) => gone.has(key) || over(seat, now()),
    work: async (seat, context) => (await work(seat, context)).client,
    why({ id }, error, context) {
      const why = whyNot(id, error, context);
      return paused.value[id] ?? why;
    },
  });
  const { begin, begun } = onceStarted(
    async (seats, context) => {
      const { kept, closing } = await restore(root, seats, now(), context);
      const guests = (await users.users.list()).filter(({ name }) => isGuest(name));
      if (guests.length) await stopPrograms(client, ownedBy(guests), context);
      const left = guests.filter(({ name }) => !kept.has(name));
      for (const { name } of left) gone.add(accountNamed(name).key);
      await leave(left, context);
      await inGeneral().catch(() => undefined);
      return closing;
    },
    async (context) => Object.values(await seatsIn(context))
  );
  return {
    ...opening,
    active,
    paused,
    environment: (owners, guests) => async (target, given) => {
      if (!active || target.conversationId === undefined) return owners(target, given);
      const context = given ?? BACKGROUND_CONTEXT;
      const id = target.conversationId as ConversationId;
      const taints = await runTaints(await options.harness, id, context);
      const own = await owners(target, given);
      if (!taints.length) return own;
      const seats = await seatsIn(context);
      const found = workOf(
        taints.map(({ seat }) => seatIn(seats, seat)),
        now()
      );
      if ('why' in found) return refusing(own, found.why);
      try {
        await awaitWithContext(runs.claim(found.seat.id, id), context);
        const { account, client: theirs } = await work(found.seat, context);
        const { home } = account;
        const route = { client: theirs, home, cwd: home, tmp: `${home}/tmp` };
        return await guests({ ...route, instructions: own.cwd })(target, context);
      } catch (error) {
        return refusing(own, whyNot(found.seat.id, error, context));
      }
    },
    goOn,
    refusal: async (seat, tool, context) => {
      if (!TOOLS.has(tool) && !mcpTool(tool)) return GATE_REASONS.tool;
      const reason = resume(seat.id);
      return work(seat, context).then(
        () => reason,
        (error: unknown) => whyNot(seat.id, error, context)
      );
    },
    ...reading({
      homeOf,
      reads,
      mounts: asRoot.mounts,
      whyNot,
      seatsIn,
      now,
      scrub: options.scrub,
      around: opening.around,
    }),
    async told(seat) {
      if (!active) return undefined;
      for (const name of Object.keys(NEEDED)) if (!(await has(name))) return undefined;
      const home = await homeOf(seat).catch(() => undefined);
      if (home === undefined) return undefined;
      return toolsText(home, await has(NO_NETWORK), await described(seat, home));
    },
    ...news,
    ...watching.telling,
    taken: async (seat, others) => active && sameKey(seat, others),
    ...apart,
    inside: async (seat) => {
      const { work: id, user } = await prepared(seat);
      return users.client(id, user, WORK);
    },
    rest: (seat) => (active ? apart.aside(seat, async () => undefined) : Promise.resolve()),
    async ending(seat, context) {
      if (!active) return;
      const account = await accountOf(seat.id);
      gone.add(account.key);
      await writeSeat(root, account, { ...ENDED, cone: seat.agentId }, context);
    },
    async ended(seat, context) {
      if (!active) return;
      const account = await accountOf(seat.id);
      gone.add(account.key);
      runs.forget(seat.id);
      await ready.get(account.key)?.catch(() => undefined);
      await closed(account);
      programs.leave(seat.id);
      resume(seat.id);
      pause(seat.id);
      await leave(await named(account), context);
    },
    begin: async (seats, context) => (active ? begin(seats, context) : []),
  };
}
