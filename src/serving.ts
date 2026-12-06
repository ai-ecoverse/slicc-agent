import {
  type AcceptsTable,
  arr,
  type Contract,
  type Ctx,
  evolve,
  type FollowAttach,
  hostKind,
  isChordError,
  method,
  PluginError,
  remote,
  unknown,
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
  | { kind: 'owner' | 'control' | 'view'; link: number; device?: string }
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

export interface Members {
  methods?: readonly string[];
  state?: readonly string[];
}

export type Variants = Record<string, Members>;

export interface Tick {
  readonly gives: readonly string[];
}

type Seats = Readonly<Partial<Record<Seat, readonly string[]>>>;

export interface Declaration {
  readonly state?: readonly string[];
  readonly methods?: readonly string[];
  readonly ticks?: Readonly<Record<string, Tick>>;
  readonly seats: Seats;
  readonly variants: Readonly<Record<string, readonly string[]>>;
}

export interface History {
  since?: number;
  added?: Readonly<Record<number, readonly string[]>>;
}

export interface Admitted {
  readonly variant: string;
  readonly granted: ReadonlySet<string>;
}

export interface Declared {
  readonly state: readonly string[];
  readonly methods: readonly string[];
  readonly ticks: Readonly<Record<string, Tick>>;
}

interface Step {
  readonly declared: Declared;
  readonly variants: Variants;
  readonly methods: readonly string[];
  readonly members: ReadonlySet<string>;
  readonly plain: ReadonlySet<string>;
  readonly ticks: ReadonlySet<string>;
  readonly grants: ReadonlyMap<string, ReadonlySet<string>>;
  readonly seats: ReadonlyMap<Seat, string>;
}

const Args = arr(unknown());
const Value = unknown();

const steps = new WeakMap<Contract, Step>();
const histories = new WeakMap<Contract, readonly Contract[]>();

interface Editor {
  addMethod(variant: string, member: string, args: unknown, result: unknown): Editor;
  addState(variant: string, member: string, schema: unknown): Editor;
}

const evolved = evolve as unknown as (
  previous: Contract,
  edit: (editor: Editor) => Editor
) => Contract;

const grantOf = (ticks: Readonly<Record<string, Tick>>, names: readonly string[]): Set<string> => {
  const granted = new Set<string>();
  const visit = (name: string) => {
    if (granted.has(name)) return;
    granted.add(name);
    for (const given of ticks[name]?.gives ?? []) visit(given);
  };
  for (const name of names) visit(name);
  return granted;
};

const grantKey = (ticks: Readonly<Record<string, Tick>>, names: readonly string[]): string =>
  [...grantOf(ticks, names)].sort().join(' ');

function checked(name: string, declared: Declaration): ReadonlyMap<Seat, string> {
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
  const granting = [
    ...Object.entries(declared.variants).map(([variant, names]) => ({
      by: `variant ${variant}`,
      names,
    })),
    ...Object.entries(declared.seats).map(([seat, names]) => ({ by: `seat ${seat}`, names })),
  ];
  for (const { by, names } of granting)
    for (const tick of names) if (!(tick in ticks)) fail(`${by} grants ${tick}, which is no tick`);
  const byGrant = new Map<string, string>();
  for (const [variant, names] of Object.entries(declared.variants)) {
    const key = grantKey(ticks, names);
    const same = byGrant.get(key);
    if (same !== undefined) fail(`variants ${same} and ${variant} grant the same ticks`);
    byGrant.set(key, variant);
  }
  return new Map(
    Object.entries(declared.seats).map(([seat, names]) => [
      seat as Seat,
      byGrant.get(grantKey(ticks, names)) ?? fail(`seat ${seat} grants what no variant does`),
    ])
  );
}

function stepOf(
  declared: Declaration,
  seats: ReadonlyMap<Seat, string>,
  later: ReadonlySet<string>
): Step {
  const ticks = declared.ticks ?? {};
  const given = new Set(Object.values(ticks).flatMap((tick) => tick.gives));
  const present = (member: string) => !later.has(member);
  const state = (declared.state ?? []).filter(present);
  const methods = (declared.methods ?? []).filter(present);
  const members = new Set([...state, ...methods]);
  const plain = new Set([...members].filter((member) => !given.has(member)));
  const grants = new Map(
    Object.entries(declared.variants).map(([variant, names]) => [
      variant,
      new Set([...grantOf(ticks, names)].filter(present)),
    ])
  );
  const variants = Object.fromEntries(
    [...grants].map(([variant, granted]) => {
      const has = (member: string) => plain.has(member) || granted.has(member);
      return [variant, { state: state.filter(has), methods: methods.filter(has) }];
    })
  );
  const giving = Object.fromEntries(
    Object.entries(ticks).map(([tick, { gives }]) => [tick, { gives: gives.filter(present) }])
  );
  return {
    declared: { state, methods, ticks: giving },
    variants,
    methods,
    members,
    plain,
    ticks: new Set(Object.keys(ticks)),
    grants,
    seats,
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

export function contract(name: string, declared: Declaration, history: History = {}): Contract {
  const since = history.since ?? 1;
  const seats = checked(name, declared);
  const { added, later } = addedOf(name, declared, since, history);
  const pending = new Set(later);
  const first = stepOf(declared, seats, pending);
  let made = remote(name, {
    version: since,
    params: {},
    hostAddress: () => Agent(),
    variants: Object.fromEntries(
      Object.entries(first.variants).map(([variant, members]) => [
        variant,
        {
          state: Object.fromEntries((members.state ?? []).map((member) => [member, Value])),
          methods: Object.fromEntries(
            (members.methods ?? []).map((member) => [member, method(Args, Value)])
          ),
        },
      ])
    ),
  } as never) as Contract;
  steps.set(made, first);
  const whole = stepOf(declared, seats, new Set());
  const chain = [made];
  for (const [, members] of added) {
    made = evolved(made, (editor) => {
      for (const member of members)
        for (const [variant, shape] of Object.entries(whole.variants)) {
          if (shape.methods?.includes(member)) editor.addMethod(variant, member, Args, Value);
          if (shape.state?.includes(member)) editor.addState(variant, member, Value);
        }
      return editor;
    });
    for (const member of members) pending.delete(member);
    steps.set(made, stepOf(declared, seats, pending));
    chain.push(made);
  }
  histories.set(made, chain);
  return made;
}

export const variantsOf = (made: Contract): Variants | undefined => steps.get(made)?.variants;

export const declaredOf = (made: Contract): Declared | undefined => steps.get(made)?.declared;

const seatFor = (principal: AgentPrincipal): Seat =>
  principal.kind === 'host' ? 'control' : principal.kind;

export function admittedOf(made: Contract, principal: AgentPrincipal): Admitted | undefined {
  const step = steps.get(made) as Step;
  const variant = step.seats.get(seatFor(principal));
  return variant === undefined
    ? undefined
    : { variant, granted: step.grants.get(variant) as ReadonlySet<string> };
}

const NOTHING: ReadonlySet<string> = new Set();

export const grantedOf = (made: Contract, variant: string | undefined): ReadonlySet<string> =>
  (variant === undefined ? undefined : steps.get(made)?.grants.get(variant)) ?? NOTHING;

export const ticksOf = (made: Contract): ReadonlySet<string> => (steps.get(made) as Step).ticks;

export function methodsOf(made: Contract, granted: ReadonlySet<string>): readonly string[] {
  const step = steps.get(made) as Step;
  return step.methods.filter((member) => step.plain.has(member) || granted.has(member));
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

export const fingerprints = (contracts: readonly Contract[]): string =>
  contracts
    .map((made) => `${made.name}@${made.fingerprint}`)
    .sort()
    .join(' ');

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
  readonly variant: string | undefined;
  readonly granted: ReadonlySet<string>;
  readonly refused?: Error;
  release(): void;
  [member: string]: unknown;
}

const boundAt = new WeakMap<Remote, Contract>();

export const bindAt = (handle: Remote, made: Contract): Remote => {
  boundAt.set(handle, made);
  Object.defineProperty(handle, 'granted', {
    get: () => grantedOf(made, handle.variant),
    enumerable: true,
  });
  return handle;
};

export const refusedRemote = (refused: Error): Remote => ({
  variant: undefined,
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
