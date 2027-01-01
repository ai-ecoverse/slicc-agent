import type { Context } from '@earendil-works/chord/context';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { WatchHandle } from '@earendil-works/chord/watch';
import type { Conversation, ConversationView, Harness } from '@earendil-works/pi-durable';
import { type Clock, systemTimer } from '../clock.ts';
import { type Exact, retryWhenReady, scrubHold } from '../secrets/scrub.ts';
import { createState, type State } from '../state.ts';
import {
  type ApprovalJudge,
  ASK_MIN_MS,
  JUDGE_RESTARTED,
  type Judgement,
  NOT_SHOWN,
  readWhole,
  unreadOf,
  untrustedOf,
} from './judge.ts';
import { type ApprovalPolicies, alwaysFor } from './policy.ts';
import { type Attendance, ownerPresent } from './present.ts';
import { shownDetailExact } from './published.ts';
import {
  APPROVAL_MS,
  type Approval,
  type ApprovalDraft,
  type ApprovalKind,
  type ApprovalState,
  ApprovalsDoc,
  type ApprovalsState,
  alwaysOffered,
  cleanReason,
  type DecidedBy,
  gateOf,
  guestKind,
  heldKind,
  knownTier,
  MAX_DELAY,
  ofSeat,
  personOnly,
  prune,
  REASONS,
  type Routed,
  type Ruling,
  routable,
  route,
  ruled,
  type Settle,
  scoopTier,
  sudoApprover,
  tierOf,
} from './record.ts';

export * from './intent.ts';
export * from './judge.ts';
export * from './present.ts';
export * from './record.ts';

export type ApprovalDecided =
  { done: true; state: ApprovalState; error: null } | { done: false; state: null; error: string };

export type Decider = DecidedBy | { by: DecidedBy; device?: string; unheard?: string };

const deciderOf = (decider: Decider) => (typeof decider === 'string' ? { by: decider } : decider);

export interface Approvals {
  readonly state: State<Approval[]>;
  readonly migrated?: Promise<void>;
  request(draft: ApprovalDraft & { id?: string }, context: Context): Promise<Approval>;
  decide(
    id: string,
    answer: unknown,
    reason: string | null,
    by: Decider,
    context: Context
  ): Promise<ApprovalDecided>;
  settled(id: string, context: Context): Promise<Approval>;
  assign(id: string, reviewer: string, context: Context): Promise<Approval | undefined>;
  withdraw(id: string, reason: string | null, context: Context): Promise<Approval | undefined>;
  withdrawSeat(seat: string, context: Context): Promise<number>;
  expire(id: string, context: Context): Promise<Approval | undefined>;
  resume(agentId: string): void;
  close(): void;
}

export interface ScoopRouter {
  route(item: Approval): Promise<void>;
}

export const STOP_WAIT_MS = 30_000;

export interface ApprovalsAttach {
  harness: Pick<Harness, 'commit' | 'watchDoc'>;
  now?: () => number;
  setTimer?: Clock['setTimer'];
  ttlMs?: number;
  judge?: ApprovalJudge;
  scoops?: ScoopRouter;
  guestAlways?: (kind: ApprovalKind) => boolean;
  sudoApprover?: () => unknown;
  present?: (item: Approval, context: Context) => Promise<boolean>;
  stop?: (agentId: string, context: Context) => Promise<void>;
  turnOf?: (agentId: string, context: Context) => Promise<Conversation | undefined>;
  stopWaitMs?: number;
}

export function stopOf(agents: {
  conversation(
    agentId: string,
    context: Context
  ): Promise<(Conversation & { abort(context: Context): Promise<unknown> }) | undefined>;
}): Pick<ApprovalsAttach, 'stop' | 'turnOf'> {
  return {
    async stop(agentId, using) {
      await (await agents.conversation(agentId, using))?.abort(using);
    },
    turnOf: (agentId, using) => agents.conversation(agentId, using),
  };
}

export function stoppingAttach(
  agent: {
    agents: Parameters<typeof stopOf>[0] & { state(): unknown };
    harness: ApprovalsAttach['harness'];
    scoopReviews: ApprovalsAttach['scoops'];
  },
  policy: ApprovalPolicies,
  owners: Attendance,
  options: { judge?: ApprovalJudge; approvalMs?: number } = {}
): ApprovalsAttach {
  return {
    harness: agent.harness,
    guestAlways: alwaysFor(policy),
    sudoApprover: () => policy.current().sudo.approver,
    present: ownerPresent({ attended: owners.attended, agents: agent.agents as never }),
    scoops: agent.scoopReviews,
    ...stopOf(agent.agents),
    ...(options.judge ? { judge: options.judge } : {}),
    ...(options.approvalMs ? { ttlMs: options.approvalMs } : {}),
  };
}

const copy = (items: readonly Approval[]): Approval[] => JSON.parse(JSON.stringify(items));

function mark(item: Approval, how: Settle, at: number) {
  item.state = how.state;
  item.decidedBy = how.by;
  item.decidedAt = at;
  delete item.judging;
  if (how.reason) item.reason = how.reason;
}

const offered = (options: ApprovalsAttach, draft: ApprovalDraft): boolean => {
  if (draft.kind === 'owner-tool') return true;
  if (personOnly(draft)) return false;
  return guestKind(draft.kind) && draft.kind !== 'capture'
    ? options.guestAlways?.(draft.kind) === true
    : false;
};

const judgedKind = (item: Pick<ApprovalDraft, 'kind' | 'detail' | 'requester'>, tier: string) =>
  !personOnly(item) &&
  (item.kind === 'sudo' || tier === 'agent' || tier === 'user' || scoopTier(tier));

function detailOf(draft: ApprovalDraft): ApprovalDraft['detail'] {
  if (draft.kind !== 'sudo' || draft.always !== false) return draft.detail;
  return { ...draft.detail, writable: false };
}

function fresh(
  draft: ApprovalDraft & { id?: string },
  at: number,
  ttl: number,
  options: ApprovalsAttach
): Approval {
  const tier = tierOf(draft, sudoApprover(options.sudoApprover?.()));
  const judges = Boolean(options.judge && judgedKind(draft, tier));
  const item = {
    ...draft,
    detail: detailOf(draft),
    tier,
    id: draft.id ?? `apr-${crypto.randomUUID()}`,
    state: 'pending',
    decidedBy: null,
    always: !judges && offered(options, draft) && readWhole(draft),
    ...(judges ? { judging: true } : {}),
    createdAt: at,
    expiresAt: draft.expiresAt ?? at + ttl,
  } as Approval;
  if (!knownTier(item.tier))
    mark(item, { state: 'unanswered', by: 'host', reason: REASONS.unknownTier }, at);
  else if (!routable(draft.kind, item.tier))
    mark(item, { state: 'unanswered', by: 'host', reason: REASONS.unroutable }, at);
  return item;
}

const withdrawIn =
  (match: (item: Approval) => boolean, reason: string | undefined, now: () => number) =>
  (doc: ApprovalsState) => {
    const hit = doc.items.filter((item) => item.state === 'pending' && match(item));
    for (const item of hit)
      mark(item, { state: 'withdrawn', by: 'host', ...(reason ? { reason } : {}) }, now());
    return hit.map((item) => copy([item])[0] as Approval);
  };

export const NO_STOP = "This agent can't stop a turn.";

const EVIDENCE = 1;
const LEGACY_CUT = '[redacted:';

type Halts = ReturnType<typeof haltsOf>;

type Halt = { agentId: string; done: Promise<void>; release: () => void };

const runningOf = (view: ConversationView | undefined) =>
  Boolean((view?.docs?.['pi.live'] as { run?: unknown } | undefined)?.run);

function bounded(done: Promise<void>, ms: number): Promise<void> {
  let clear = () => {};
  const timer = new Promise<void>((resolve) => {
    const id = setTimeout(resolve, ms);
    clear = () => clearTimeout(id);
  });
  return Promise.race([done, timer]).finally(clear);
}

function armResume(
  resume: (agentId: string) => void,
  turnOf: ApprovalsAttach['turnOf'],
  agentId: string
) {
  if (!turnOf) return;
  void turnOf(agentId, BACKGROUND_CONTEXT)
    .then(async (conversation) => {
      if (!conversation) return;
      const watched = await conversation.watch(BACKGROUND_CONTEXT);
      let idle = !runningOf(watched.value);
      watched.start(async (call) => {
        if (call.kind !== 'value') return;
        const running = runningOf(call.value);
        if (idle && running) {
          resume(agentId);
          await watched.stop();
        }
        idle = !running;
      });
    })
    .catch(() => undefined);
}

function haltsOf(
  stop: ApprovalsAttach['stop'],
  turnOf: ApprovalsAttach['turnOf'],
  stopWaitMs: number
) {
  const stopping = new Map<object, Halt>();
  const stopped = new Set<string>();
  const of = (agentId: string) =>
    [...stopping.values()].filter((entry) => entry.agentId === agentId);
  const drop = (token: object) => {
    stopping.get(token)?.release();
    stopping.delete(token);
  };
  const resume = (agentId: string) => {
    stopped.delete(agentId);
  };
  return {
    halted: (agentId: string) => of(agentId).length > 0 || stopped.has(agentId),
    async idle(agentId: string) {
      while (of(agentId).length) await Promise.all(of(agentId).map((entry) => entry.done));
    },
    able: (ruling: Ruling): Ruling => (ruling.stop && !stop ? { error: NO_STOP } : ruling),
    begin(token: object, agentId: string) {
      let release = () => {};
      const done = new Promise<void>((resolve) => {
        release = resolve;
      });
      drop(token);
      stopping.set(token, { agentId, done, release });
      stopped.add(agentId);
    },
    drop,
    resume,
    async end(token: object) {
      const entry = stopping.get(token);
      if (!entry) return;
      const done = Promise.resolve()
        .then(() => stop?.(entry.agentId, BACKGROUND_CONTEXT))
        .catch(() => undefined);
      await bounded(done, stopWaitMs);
      drop(token);
      armResume(resume, turnOf, entry.agentId);
    },
  };
}

type Deciding = {
  token: object;
  by: DecidedBy;
  device: string | undefined;
  unheard: string | undefined;
  ruling: (item: Approval) => Ruling;
  halts: Halts;
  now: () => number;
};

const decidedIn =
  (id: string, { token, by, device, unheard, ruling: rule, halts, now }: Deciding) =>
  (doc: ApprovalsState): ApprovalDecided => {
    halts.drop(token);
    const item = doc.items.find((entry) => entry.id === id);
    const ruling: Ruling = item ? rule(item) : { error: `There is no approval ${id}.` };
    if (item && unheard && ruling.settle?.state === 'approved') {
      item.tier = 'user';
      item.verdictError = unheard;
      delete item.verdict;
      delete item.judging;
      return { done: true, state: item.state, error: null };
    }
    if (item && ruling.settle) {
      if (ruling.answer) item.answer = ruling.answer;
      if (device && ruling.settle.by === by) item.device = device;
      mark(item, ruling.settle, now());
    }
    if (ruling.error) return { done: false, state: null, error: ruling.error };
    if (ruling.stop) {
      halts.begin(token, ruling.stop);
      stoppedIn(ruling.stop, id, now)(doc);
    }
    return { done: true, state: (item as Approval).state, error: null };
  };

const stoppedIn = (agentId: string, id: string, now: () => number) =>
  withdrawIn(
    (item) => item.id !== id && item.agentId === agentId && heldKind(item.kind),
    REASONS.stopped,
    now
  );

type Judged = { judgement: Judgement; present: boolean; offer?: boolean };

const routeOf = (item: Approval, { judgement, present }: Judged): Routed =>
  route(judgement.verdict, item.requester, gateOf(item.tier), present);

const alwaysAsked = (kind: ApprovalKind, guestAlways: ApprovalsAttach['guestAlways']): boolean =>
  kind === 'owner-tool' || guestAlways?.(kind) === true;

function unjudged(item: Approval, guestAlways: ApprovalsAttach['guestAlways']): void {
  delete item.judging;
  item.verdictError = JUDGE_RESTARTED;
  item.always = askedAlways(item, alwaysAsked(item.kind, guestAlways));
}

function askedAlways(item: Approval, offer: boolean): boolean {
  if (item.kind === 'sudo') return alwaysOffered(item);
  if (item.kind === 'capture') return alwaysOffered(item) && offer;
  return offer && readWhole(item);
}

const handedOver = (item: Approval) => item.state === 'pending' && !item.judging;

const judgedIn = (id: string, found: Judged, now: () => number) => (doc: ApprovalsState) => {
  const item = doc.items.filter((entry) => !handedOver(entry)).find((entry) => entry.id === id);
  if (!item) return undefined;
  const unread = unreadOf(item);
  const kept = unread ? { error: unread, cost: found.judgement.cost ?? null } : found.judgement;
  const judged = { ...found, judgement: kept };
  const late = item.state === 'unanswered' && item.reason === REASONS.timeout && !item.verdict;
  if (item.state !== 'pending' && !(late && kept.verdict)) return undefined;
  delete item.judging;
  if (kept.verdict) item.verdict = kept.verdict;
  else item.verdictError = kept.error ?? 'the judge gave no verdict';
  const scooped = scoopTier(item.tier);
  const shown = kept.error !== NOT_SHOWN;
  if (!shown && !scooped) item.cut = true;
  const done = () => ({ item: copy([item])[0] as Approval, judgement: kept });
  if (late) return done();
  const routed = routeOf(item, judged);
  if (routed === 'ask') {
    if (!scooped) item.tier = 'user';
    item.always = shown && askedAlways(item, judged.offer === true);
    return done();
  }
  const at = now();
  const ruling = ruled(item, routed === 'approve' ? 'once' : 'deny', null, 'judge', at);
  if (ruling.answer) item.answer = ruling.answer;
  if (ruling.settle) mark(item, ruling.settle, at);
  return done();
};

async function judgedBy(
  judge: ApprovalJudge,
  present: ApprovalsAttach['present'],
  item: Approval,
  using: Context,
  now: () => number
): Promise<Judged> {
  const judgement = await judge
    .judge(item, using)
    .catch((error: unknown): Judgement => ({ error: String(error) }));
  if (judgement.verdict?.level !== 3 || !present || item.tier !== 'agent')
    return { judgement, present: false };
  const there = await present(item, using).catch(() => false);
  return { judgement, present: there && item.expiresAt - now() >= ASK_MIN_MS };
}

type Serial = <R>(change: (doc: ApprovalsState) => R, using: Context) => Promise<R>;

function judgeRunner(run: {
  serial: Serial;
  present: ApprovalsAttach['present'];
  guestAlways: ApprovalsAttach['guestAlways'];
  now: () => number;
  closed: () => boolean;
}) {
  const { serial, now } = run;
  return async (judge: ApprovalJudge, item: Approval, using: Context) => {
    const signal = using.abortSignal;
    let gone = false;
    const abort = () => {
      gone = true;
      void serial(
        withdrawIn((entry) => entry.id === item.id && entry.tier === 'agent', REASONS.aborted, now),
        BACKGROUND_CONTEXT
      ).catch(() => undefined);
    };
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    const found = await judgedBy(judge, run.present, item, using, now);
    signal?.removeEventListener('abort', abort);
    if (gone || run.closed()) return;
    const judged = { ...found, offer: alwaysAsked(item.kind, run.guestAlways) };
    const after = await serial(judgedIn(item.id, judged, now), BACKGROUND_CONTEXT).catch(
      () => undefined
    );
    if (!after) return;
    await judge.record?.(after.item, after.judgement, BACKGROUND_CONTEXT).catch(() => undefined);
  };
}

function reviewStarter(
  { judge, scoops }: ApprovalsAttach,
  judging: ReturnType<typeof judgeRunner>,
  state: State<Approval[]>
) {
  return async (item: Approval, using: Context) => {
    if (scoopTier(item.tier)) {
      await scoops?.route(item).catch(() => undefined);
      if (state.value?.find(({ id }) => id === item.id)?.state !== 'pending') return;
    }
    if (!judge || !judgedKind(item, item.tier)) return;
    await judging(judge, item, item.tier === 'agent' ? using : BACKGROUND_CONTEXT);
  };
}

async function forFiling<T extends ApprovalDraft>(draft: T, using: Context): Promise<T> {
  if (draft.kind === 'sudo' && draft.replay) return draft;
  await scrubHold().ready(using.abortSignal);
  const { value: detail, exact } = await shownDetailExact(draft, { signal: using.abortSignal });
  return { ...draft, detail, ...(exact ? {} : { cut: true }) };
}

async function migrate(
  initial: Approval[],
  state: State<Approval[]>,
  serial: Serial,
  toScoop: (item: Approval) => void,
  signal: AbortSignal
): Promise<void> {
  if (!initial.length) return;
  await retryWhenReady(async () => {
    const details = await Promise.all(initial.map((item) => shownDetailExact(item, { signal })));
    signal.throwIfAborted();
    const replacements = new Map(
      initial.flatMap((item, i) => {
        const before = JSON.stringify(item.detail);
        const { value: detail, exact } = details[i] as Exact<Approval['detail']>;
        const same = JSON.stringify(detail) === before;
        return same && exact ? [] : [[item.id, { before, detail, exact }] as const];
      })
    );
    if (replacements.size)
      await serial((doc) => {
        signal.throwIfAborted();
        for (const item of doc.items) {
          const match = replacements.get(item.id);
          if (!match || JSON.stringify(item.detail) !== match.before) continue;
          item.detail = match.detail;
          if (!match.exact) item.cut = true;
          if (item.always && !readWhole(item)) item.always = false;
        }
      }, BACKGROUND_CONTEXT);
  }, signal);
  signal.throwIfAborted();
  const ids = new Set(initial.map((item) => item.id));
  for (const item of state.value) if (ids.has(item.id)) toScoop(item);
}

function following(
  watch: WatchHandle<Readonly<ApprovalsState>>,
  changed: (using: Context, items: Approval[]) => void
) {
  const items = () => watch.value.items;
  let shown = items();
  return (using: Context) => {
    const now = items();
    if (now === shown) return;
    shown = now;
    changed(using, copy(now));
  };
}

function settledIn(state: State<Approval[]>, id: string, using: Context): Promise<Approval> {
  return new Promise((resolve, reject) => {
    const signal = using.abortSignal;
    let done = false;
    let off: (() => void) | undefined;
    const finish = (end: () => void) => {
      done = true;
      off?.();
      signal?.removeEventListener('abort', abort);
      end();
    };
    const abort = () => finish(() => reject(signal?.reason));
    const check = (items: readonly Approval[] | undefined) => {
      const item = items?.find((entry) => entry.id === id);
      if (!item) finish(() => reject(new Error(`There is no approval ${id}.`)));
      else if (item.state !== 'pending') finish(() => resolve(item));
    };
    if (signal?.aborted) return abort();
    check(state.value);
    if (done) return;
    signal?.addEventListener('abort', abort, { once: true });
    off = state.subscribe((items) => check(items));
  });
}

function legacyCuts(doc: ApprovalsState): void {
  if (doc.evidence === EVIDENCE) return;
  doc.evidence = EVIDENCE;
  for (const item of doc.items)
    if (item.state === 'pending' && untrustedOf(item).includes(LEGACY_CUT)) item.cut = true;
}

export async function attachApprovals(
  options: ApprovalsAttach,
  context: Context = BACKGROUND_CONTEXT
): Promise<Approvals> {
  const { harness } = options;
  const now = options.now ?? Date.now;
  const ttl = options.ttlMs ?? APPROVAL_MS;
  const setTimer = options.setTimer ?? systemTimer;
  const timers = new Map<string, () => void>();
  const halts = haltsOf(options.stop, options.turnOf, options.stopWaitMs ?? STOP_WAIT_MS);
  let line: Promise<unknown> = Promise.resolve();
  let closed = false;
  const settle = (item: Approval, how: Settle) => mark(item, how, now());
  const write = <R>(
    change: (doc: ApprovalsState) => R,
    using: Context
  ): Promise<{ result: R; items: Approval[] }> =>
    harness.commit(async (tx) => {
      const doc = await tx.doc(ApprovalsDoc);
      const result = change(doc);
      doc.items = prune(doc.items);
      return { result, items: copy(doc.items) };
    }, using);
  const startup = await write((doc) => {
    legacyCuts(doc);
    for (const item of doc.items) {
      if (item.state !== 'pending') continue;
      if (heldKind(item.kind))
        settle(item, { state: 'withdrawn', by: 'host', reason: REASONS.restart });
      else if (item.expiresAt <= now())
        settle(item, { state: 'unanswered', by: 'host', reason: REASONS.timeout });
      else if (options.judge && item.tier === 'agent') item.tier = 'user';
      if (item.state === 'pending' && item.judging) unjudged(item, options.guestAlways);
      if (item.always && !readWhole(item)) item.always = false;
    }
  }, context);
  const state = createState<Approval[]>(startup.items);
  const watch = await harness.watchDoc(ApprovalsDoc, context);
  if (!watch) throw new Error('approvals document is missing');
  const follow = following(watch, (using, items) => {
    state.replace(using, items);
    arm(items);
  });
  follow(context);
  watch.start(async (call, using) => {
    if (call.kind === 'value') follow(using);
  });
  const serial = <R>(change: (doc: ApprovalsState) => R, using: Context): Promise<R> => {
    const run = line.then(async () => {
      const { result } = await write(change, using);
      follow(using);
      return result;
    });
    line = run.catch(() => undefined);
    return run;
  };
  const expire = (id: string) => {
    timers.delete(id);
    const due = (state.value as Approval[]).find((entry) => entry.id === id);
    if (due?.state === 'pending' && due.expiresAt > now()) return arm(state.value as Approval[]);
    void serial((doc) => {
      const item = doc.items.find((entry) => entry.id === id);
      if (item?.state === 'pending' && item.expiresAt <= now())
        settle(item, { state: 'unanswered', by: 'host', reason: REASONS.timeout });
    }, BACKGROUND_CONTEXT).catch(() => undefined);
  };
  function arm(items: readonly Approval[]) {
    const pending = new Set<string>();
    for (const item of items) {
      if (item.state !== 'pending') continue;
      pending.add(item.id);
      if (timers.has(item.id) || closed) continue;
      timers.set(
        item.id,
        setTimer(() => expire(item.id), Math.min(MAX_DELAY, Math.max(0, item.expiresAt - now())))
      );
    }
    for (const [id, timer] of timers)
      if (!pending.has(id)) {
        timer();
        timers.delete(id);
      }
  }
  arm(startup.items);
  const toScoop = (item: Approval) => {
    if (options.scoops && item.state === 'pending' && scoopTier(item.tier))
      void options.scoops.route(item).catch(() => undefined);
  };
  const migration = new AbortController();
  const migrated = migrate(startup.items, state, serial, toScoop, migration.signal);
  void migrated.catch(() => undefined);
  const withdrawWhere = (match: (item: Approval) => boolean, reason: string | undefined) =>
    withdrawIn(match, reason, now);
  const judging = judgeRunner({
    serial,
    present: options.present,
    guestAlways: options.guestAlways,
    now,
    closed: () => closed,
  });
  const review = reviewStarter(options, judging, state);
  return {
    state,
    migrated,
    async request(draft, using) {
      let created = true;
      const held = heldKind(draft.kind) && halts.halted(draft.agentId);
      if (held) await halts.idle(draft.agentId);
      const filed = await forFiling(draft, using);
      const made = await serial((doc) => {
        const kept = draft.id && doc.items.find((entry) => entry.id === draft.id);
        if (kept) {
          created = false;
          return copy([kept])[0] as Approval;
        }
        using.abortSignal?.throwIfAborted();
        const item = fresh(filed, now(), ttl, options);
        if (item.state === 'pending' && heldKind(item.kind) && (held || halts.halted(item.agentId)))
          settle(item, { state: 'withdrawn', by: 'host', reason: REASONS.stopped });
        doc.items.push(item);
        return copy([item])[0] as Approval;
      }, using);
      if (created && made.state === 'pending') void review(made, using);
      return made;
    },
    async decide(id, answer, reason, decider, using) {
      const { by, device, unheard } = deciderOf(decider);
      const token = {};
      const ruling = (item: Approval) => halts.able(ruled(item, answer, reason, by, now()));
      const deciding = { token, by, device, unheard, ruling, halts, now };
      const decided = await serial(decidedIn(id, deciding), using).catch((error: unknown) => {
        halts.drop(token);
        throw error;
      });
      await halts.end(token);
      return decided;
    },
    settled: (id, using) => settledIn(state, id, using),
    assign(id, reviewer, using) {
      return serial((doc) => {
        const item = doc.items.find((entry) => entry.id === id);
        if (item?.state === 'pending' && scoopTier(item.tier)) item.reviewer ??= reviewer;
        return item ? (copy([item])[0] as Approval) : undefined;
      }, using);
    },
    async withdraw(id, reason, using) {
      const [hit] = await serial(
        withdrawWhere((item) => item.id === id, cleanReason(reason)),
        using
      );
      return hit;
    },
    async withdrawSeat(seat, using) {
      return (
        await serial(
          withdrawWhere((item) => ofSeat(item, seat), REASONS.revoked),
          using
        )
      ).length;
    },
    async expire(id, using) {
      return serial((doc) => {
        const item = doc.items.find((entry) => entry.id === id);
        if (item?.state === 'pending' && item.expiresAt <= now())
          settle(item, { state: 'unanswered', by: 'host', reason: REASONS.timeout });
        return item ? (copy([item])[0] as Approval) : undefined;
      }, using);
    },
    resume(agentId) {
      halts.resume(agentId);
    },
    close() {
      closed = true;
      migration.abort();
      for (const timer of timers.values()) timer();
      timers.clear();
      void watch.stop();
    },
  };
}
