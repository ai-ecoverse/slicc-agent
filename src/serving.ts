import {
  type AcceptsTable,
  type Admission,
  allow,
  arr,
  type Contract,
  type Ctx,
  constant,
  deny,
  evolve,
  type FollowAttach,
  hostKind,
  isChordError,
  method,
  obj,
  PluginError,
  remote,
  str,
  unknown,
  type Watchable,
} from '@earendil-works/chord';
import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from '@earendil-works/chord/context';
import { diffRevisions } from '@earendil-works/chord/delta';
import type { JsonValue } from '@earendil-works/chord/json';
import type { WatchHandle } from '@earendil-works/chord/watch';
import { createState, type MutableState, type State } from './state.ts';
import { otherService } from './wire.ts';

export const AGENT_HOST = 'slicc-agent';

export const Agent = hostKind(AGENT_HOST);

export type Seat = 'owner' | 'control' | 'view' | 'guest';

export type GuestPrincipal = {
  id: string;
  name: string;
  epoch: number;
};

export type LinkCalls = { running: number; readonly max: number };

export type AgentPrincipal =
  | { kind: 'owner' | 'control' | 'view'; link: number; device?: string; guestFiles?: true }
  | { kind: 'guest'; link: number; guest: GuestPrincipal; calls: LinkCalls }
  | { kind: 'host' };

export const SELF: AgentPrincipal = { kind: 'host' };

export const principalKey = (principal: AgentPrincipal): string => {
  if (principal.kind === 'host') return 'host';
  if (principal.kind === 'guest') {
    const { guest, link } = principal;
    return `guest:${guest.id}:e${guest.epoch}:${link}`;
  }
  return `${principal.kind}:${principal.link}`;
};

export interface Tick {
  readonly gives: readonly string[];
}

export type Seats = Readonly<Partial<Record<Seat | 'guestFiles', readonly string[]>>>;

export interface Declaration {
  readonly state?: readonly string[];
  readonly methods?: readonly string[];
  readonly ticks?: Readonly<Record<string, Tick>>;
  readonly seats: Seats;
}

export interface History {
  since?: number;
  added?: Readonly<Record<number, readonly string[]>>;
}

export interface Declared {
  readonly state: readonly string[];
  readonly methods: readonly string[];
  readonly ticks: Readonly<Record<string, Tick>>;
}

interface Step {
  readonly declared: Declared;
  readonly methods: readonly string[];
  readonly members: ReadonlySet<string>;
  readonly plain: ReadonlySet<string>;
  readonly ticks: ReadonlySet<string>;
  readonly grants: readonly string[];
  readonly seats: Seats;
}

const Args = arr(unknown());
const Value = unknown();
const Admitted = obj({ seat: str() });

const steps = new WeakMap<Contract, Step>();
const histories = new WeakMap<Contract, readonly Contract[]>();

interface Editor {
  addMethod(member: string, args: unknown, result: unknown): Editor;
  addState(member: string, schema: unknown): Editor;
  changeTick(tick: string, change: { gives: readonly string[] }): Editor;
}

const evolved = evolve as unknown as (
  previous: Contract,
  edit: (editor: Editor) => Editor
) => Contract;

function checked(name: string, declared: Declaration): void {
  const fail = (problem: string): never => {
    throw new Error(`${name}: ${problem}`);
  };
  const ticks = declared.ticks ?? {};
  const members = new Set([...(declared.state ?? []), ...(declared.methods ?? [])]);
  for (const [tick, { gives }] of Object.entries(ticks)) {
    if (members.has(tick)) fail(`tick ${tick} is also a member`);
    for (const given of gives)
      if (!members.has(given) && !(given in ticks))
        fail(`tick ${tick} gives ${given}, which is no member or tick`);
  }
  for (const [seat, names] of Object.entries(declared.seats))
    for (const tick of names)
      if (!(tick in ticks)) fail(`seat ${seat} grants ${tick}, which is no tick`);
}

function stepOf(declared: Declaration, later: ReadonlySet<string>): Step {
  const ticks = declared.ticks ?? {};
  const present = (member: string) => !later.has(member);
  const state = (declared.state ?? []).filter(present);
  const methods = (declared.methods ?? []).filter(present);
  const members = new Set([...state, ...methods]);
  const giving = Object.fromEntries(
    Object.entries(ticks).map(([tick, { gives }]) => [tick, { gives: gives.filter(present) }])
  );
  const given = new Set(
    Object.values(giving).flatMap((tick) => tick.gives.filter((name) => members.has(name)))
  );
  return {
    declared: { state, methods, ticks: giving },
    methods,
    members,
    plain: new Set([...members].filter((member) => !given.has(member))),
    ticks: new Set(Object.keys(ticks)),
    grants: [...Object.keys(ticks), ...given].sort(),
    seats: declared.seats,
  };
}

function addedOf(name: string, declared: Declaration, since: number, history: History) {
  const added = Object.entries(history.added ?? {})
    .map(([version, members]) => [Number(version), members] as const)
    .sort(([one], [other]) => one - other);
  const known = new Set([...(declared.state ?? []), ...(declared.methods ?? [])]);
  const seen = new Set<string>();
  added.forEach(([version, members], index) => {
    if (version !== since + index + 1)
      throw new Error(`${name}: added versions must follow v${since} one by one`);
    for (const member of members) {
      if (!known.has(member) || seen.has(member))
        throw new Error(`${name} v${version}: ${member} is not a new member`);
      seen.add(member);
    }
  });
  return { added, later: seen };
}

const edited = (editor: Editor, before: Declared, after: Declared, members: readonly string[]) => {
  let made = editor;
  for (const member of members)
    made = after.methods.includes(member)
      ? made.addMethod(member, Args, Value)
      : made.addState(member, Value);
  for (const [tick, { gives }] of Object.entries(after.ticks))
    if (gives.length !== before.ticks[tick]?.gives.length) made = made.changeTick(tick, { gives });
  return made;
};

export function contract(name: string, declared: Declaration, history: History = {}): Contract {
  const since = history.since ?? 1;
  checked(name, declared);
  const { added, later } = addedOf(name, declared, since, history);
  const pending = new Set(later);
  const first = stepOf(declared, pending);
  let made = remote(name, {
    version: since,
    params: {},
    hostAddress: () => Agent(),
    admission: Admitted,
    state: Object.fromEntries(first.declared.state.map((member) => [member, Value])),
    methods: Object.fromEntries(
      first.declared.methods.map((member) => [member, method(Args, Value)])
    ),
    ticks: first.declared.ticks,
  } as never) as Contract;
  steps.set(made, first);
  const chain = [made];
  for (const [, members] of added) {
    const before = (steps.get(made) as Step).declared;
    for (const member of members) pending.delete(member);
    const next = stepOf(declared, pending);
    made = evolved(made, (editor) => edited(editor, before, next.declared, members));
    steps.set(made, next);
    chain.push(made);
  }
  histories.set(made, chain);
  return made;
}

export const declaredOf = (made: Contract): Declared | undefined => steps.get(made)?.declared;

export const ticksOf = (made: Contract): ReadonlySet<string> => (steps.get(made) as Step).ticks;

export const grantsOf = (made: Contract): readonly string[] => (steps.get(made) as Step).grants;

export function methodsOf(made: Contract, granted: ReadonlySet<string>): readonly string[] {
  const step = steps.get(made) as Step;
  return step.methods.filter((member) => step.plain.has(member) || granted.has(member));
}

export const CLOSED_TO_GUESTS = 'a guest seat has only its transcript and propose';

const seatFor = (principal: AgentPrincipal): Seat =>
  principal.kind === 'host' ? 'control' : principal.kind;

const extraFor = (seats: Seats, principal: AgentPrincipal): readonly string[] =>
  principal.kind === 'control' && principal.guestFiles ? (seats.guestFiles ?? []) : [];

export type SeatAdmission = Admission<{ seat: Seat; granted: readonly string[] }>;

export function admitSeat(
  made: Contract
): (params: unknown, principal: AgentPrincipal) => Watchable<SeatAdmission> {
  const { seats } = steps.get(made) as Step;
  return (_params, principal) => {
    const seat = seatFor(principal);
    const granted = seats[seat];
    return constant(
      (granted
        ? allow({ seat, granted: [...granted, ...extraFor(seats, principal)] })
        : deny(CLOSED_TO_GUESTS)) as never
    );
  };
}

export const historyOf = (made: Contract): readonly Contract[] => histories.get(made) ?? [made];

export const acceptsOf = (made: Contract): AcceptsTable<Contract> =>
  Object.fromEntries(
    historyOf(made)
      .slice(0, -1)
      .map((older) => [older.version, {}])
  );

export const serviceOf = (made: Contract): string =>
  made.name.slice(made.name.lastIndexOf('.') + 1);

export type Callable = (...args: unknown[]) => Promise<unknown>;

export const contextOf = (ctx: Ctx): Context =>
  ctx.abortSignal ? withAbortSignal(ctx.abortSignal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;

const coded = (error: unknown): unknown => {
  if (isChordError(error) || error instanceof PluginError || !(error instanceof Error))
    return error;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && code ? new PluginError(code, error.message) : error;
};

export type Served = Record<string, (args: unknown[], ctx: Ctx) => Promise<unknown>>;

export function served(impl: () => object, names: readonly string[]): Served {
  return Object.fromEntries(
    names.map((name) => [
      name,
      async (args: unknown[], ctx: Ctx) => {
        try {
          return await ((impl() as Record<string, Callable>)[name] as Callable)(
            ...args,
            contextOf(ctx)
          );
        } catch (error) {
          throw coded(error);
        }
      },
    ])
  );
}

type Observer = Parameters<FollowAttach<unknown>>[0];

interface Fanout {
  last: unknown;
  readonly observers: Set<Observer>;
  off: () => void;
}

const fanouts = new WeakMap<State<unknown>, Fanout>();

function fanoutOf(state: State<unknown>): Fanout {
  const known = fanouts.get(state);
  if (known) return known;
  const made: Fanout = { last: state.value, observers: new Set(), off: () => undefined };
  made.off = state.subscribe((next, context) => {
    if (next === made.last) return;
    const ops = diffRevisions(made.last as JsonValue, next as JsonValue);
    made.last = next;
    for (const observer of [...made.observers])
      observer.advance({ kind: 'value', value: next, ops, retired: false }, context);
  });
  fanouts.set(state, made);
  return made;
}

export function following<T>(source: () => State<T>): FollowAttach<T> {
  return async (observer) => {
    const state = source() as State<unknown>;
    const fanout = fanoutOf(state);
    fanout.observers.add(observer);
    return {
      value: fanout.last as T,
      detach() {
        fanout.observers.delete(observer);
        if (fanout.observers.size > 0 || fanouts.get(state) !== fanout) return;
        fanouts.delete(state);
        fanout.off();
      },
    };
  };
}

export interface Remote {
  readonly granted: ReadonlySet<string>;
  readonly refused?: Error;
  release(): void;
  [member: string]: unknown;
}

const boundAt = new WeakMap<Remote, Contract>();

export const bindAt = (handle: Remote, made: Contract): Remote => {
  boundAt.set(handle, made);
  return handle;
};

const NOTHING: ReadonlySet<string> = new Set();

export const refusedRemote = (refused: Error): Remote => ({
  granted: NOTHING,
  refused,
  release: () => undefined,
});

const plainAt = (handle: Remote): ReadonlySet<string> => {
  const made = boundAt.get(handle);
  return (made && steps.get(made)?.plain) ?? NOTHING;
};

export const offers = (handle: Remote, name: string): boolean =>
  plainAt(handle).has(name) || handle.granted.has(name);

const lacking = (handle: Remote, name: string): Error | undefined => {
  if (handle.refused) return handle.refused;
  const made = boundAt.get(handle);
  if (!made || steps.get(made)?.members.has(name)) return undefined;
  return otherService(serviceOf(made));
};

export type LiveState<T> = State<T> & { readonly live: boolean };

export interface Replica<T> {
  readonly state: LiveState<T>;
  stop(): void;
}

export function replica<T extends object>(
  member: { readonly value: T; watch(context: Context): Promise<WatchHandle<T>> },
  context: Context
): Replica<T> {
  const local: MutableState<T> = createState(member.value);
  let stopped = false;
  let live = false;
  let watch: WatchHandle<T> | undefined;
  member.watch(context).then(
    (made) => {
      watch = made;
      if (stopped) {
        void made.stop();
        return;
      }
      local.replace(context, made.value);
      live = true;
      made.start(async (call, using) => {
        live = call.kind === 'value';
        if (call.kind === 'value') local.replace(using, call.value);
      });
      void made.closed.then(() => {
        live = false;
      });
    },
    () => undefined
  );
  const view: LiveState<T> = {
    get value() {
      return local.value;
    },
    get live() {
      return live && !stopped;
    },
    subscribe: (listener) => local.subscribe(listener),
  };
  return {
    state: view,
    stop() {
      stopped = true;
      void watch?.stop();
    },
  };
}

export const CLOSED = 'the connection to the agent is closed';

export function plain(error: unknown): unknown {
  if (error instanceof PluginError) {
    const made = new Error(error.message);
    return error.code === 'internal' ? made : Object.assign(made, { code: error.code });
  }
  if (!isChordError(error)) return error;
  if (error.code === 'released') return Object.assign(new Error(CLOSED), { code: 'released' });
  const prefix = error.reason ? `${error.code}/${error.reason}: ` : `${error.code}: `;
  const message = error.message.startsWith(prefix)
    ? error.message.slice(prefix.length)
    : error.message;
  return Object.assign(new Error(message), { code: error.code });
}

const isContext = (value: unknown): value is Context =>
  typeof value === 'object' &&
  value !== null &&
  'abortSignal' in value &&
  typeof (value as Context).value === 'function';

export function bound<T extends object>(
  handle: Remote,
  names: readonly string[],
  absent: (name: string) => Callable
): T {
  return Object.fromEntries(
    names.map((name) => {
      const refused = lacking(handle, name);
      if (refused) return [name, () => Promise.reject(refused)];
      if (!offers(handle, name)) return [name, absent(name)];
      const call = handle[name] as (args: unknown[], context: Context) => Promise<unknown>;
      return [
        name,
        async (...given: unknown[]) => {
          const last = given.at(-1);
          const context = isContext(last) ? last : BACKGROUND_CONTEXT;
          const args = isContext(last) ? given.slice(0, -1) : given;
          try {
            return await call(args, context);
          } catch (error) {
            throw plain(error);
          }
        },
      ];
    })
  ) as T;
}
