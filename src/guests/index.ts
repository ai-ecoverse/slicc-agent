import type { Context } from '@earendil-works/chord/context';
import { BACKGROUND_CONTEXT, withCancel } from '@earendil-works/chord/context';
import { type ConversationId, type Harness, InboxDoc, LiveDoc } from '@earendil-works/pi-durable';
import { type Agents, live as alive } from '../agents.ts';
import { OMITTED, shownRules } from '../approvals/arguments.ts';
import type { Approvals } from '../approvals/index.ts';
import type { ApprovalPolicies } from '../approvals/policy.ts';
import { ofSeat } from '../approvals/record.ts';
import { FileTrustDoc } from '../files/doc.ts';
import { wellFormedId } from '../identities.ts';
import { UNSCRUBBED } from '../secrets/device-text.ts';
import { displayCache } from '../secrets/display-cache.ts';
import { type Floor, Projection } from '../secrets/projection.ts';
import { scrubbing, scrubExact, scrubHold, scrubValues } from '../secrets/scrub.ts';
import { WAITING } from '../secrets/vault.ts';
import type { GuestPrincipal } from '../serving.ts';
import { createState, type State } from '../state.ts';
import type { GuestAccounts, Paused } from './accounts.ts';
import {
  ASKED_KIND,
  GUEST_INPUT_KIND,
  type GuestAsked,
  type GuestInput,
  guestContent,
} from './attribution.ts';
import { pausedWork } from './free.ts';
import { GUEST_REQUEST, runTaints, sealedRules } from './guard.ts';
import { DEFAULT_GUEST_POLICY, type GuestPolicy } from './policy.ts';
import {
  endReview,
  type GuestReviews,
  GuestReviewsDoc,
  KEPT_SUBMISSIONS,
  liveReviews,
  MAX_QUEUED,
  pruneReviews,
  type Review,
  type ReviewsState,
  told,
} from './review.ts';
import {
  checkDraft,
  cleanLabel,
  type GuestDraft,
  type GuestSeat,
  GuestsDoc,
  type GuestsState,
  type GuestWork,
  liveSeat,
  MAX_SEAT_MS,
  type SeatRecord,
  seatIn,
  type WorkOffer,
} from './seats.ts';
import { startAt, startNow } from './start.ts';
import { freeWork } from './working.ts';

export type GuestOpened = { seat: GuestSeat; error: null } | { seat: null; error: string };

export type Proposed =
  | { state: 'submitted'; submissionId: string; reason: null }
  | { state: 'queued'; submissionId: null; review: string; reason: null }
  | { state: 'unanswered'; submissionId: null; reason: string };

export interface ProposeRequest {
  text: string;
  requestId: string | null;
}

export interface Guests {
  readonly seats: State<GuestSeat[]>;
  readonly reviews: State<ReviewsState | null>;
  readonly shownReviews: State<ReviewsState | null>;
  open(draft: GuestDraft, context: Context): Promise<GuestOpened>;
  revoke(id: string, context: Context): Promise<{ revoked: boolean }>;
  forgetAlways(id: string, approval: string, context: Context): Promise<{ removed: boolean }>;
  admit(id: string, label: string): GuestPrincipal | null;
  record(id: string): SeatRecord | undefined;
  current(guest: GuestPrincipal): SeatRecord | undefined;
  joined(id: string): () => void;
  onEnd(listener: (id: string) => void): () => void;
  propose(guest: GuestPrincipal, request: ProposeRequest, context: Context): Promise<Proposed>;
  readonly offer: State<WorkOffer>;
  work(id: string, work: unknown, context: Context): Promise<{ error: string | null }>;
  free(seat: string, tool: string): Promise<boolean>;
  policy(): GuestPolicy;
  dispose(): void;
}

export interface GuestsOptions {
  floor?: Floor;
  harness: Pick<
    Harness,
    | 'commit'
    | 'abortSubmission'
    | 'watchDoc'
    | 'snapshot'
    | 'submission'
    | 'abortTask'
    | 'waitForTask'
    | 'conversation'
  >;
  agents: Pick<Agents, 'state' | 'conversation' | 'onChange'>;
  accounts?: GuestAccounts | undefined;
  approvals?: Pick<Approvals, 'state' | 'request' | 'withdrawSeat' | 'expire' | 'withdraw'>;
  policy?: Pick<ApprovalPolicies, 'current'> & Partial<Pick<ApprovalPolicies, 'state'>>;
  left?: boolean | undefined;
  reviews?: Pick<GuestReviews, 'task' | 'bind'>;
  now?: () => number;
  context?: Context;
}

export const MAX_PROPOSAL = 32_000;
const MAX_REQUEST = 128;
const LONGEST_TIMER = 2 ** 31 - 1;

const warned = (error: Error) => console.warn(`slicc-agent: ending a guest seat: ${error.message}`);

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const unanswered = (reason: string): Proposed => ({
  state: 'unanswered',
  submissionId: null,
  reason,
});

function prune(all: Record<string, SeatRecord>, at: number) {
  for (const [id, record] of Object.entries(all)) {
    const over = record.revoked ?? record.expiresAt;
    if (over !== null && at - over > MAX_SEAT_MS) delete all[id];
  }
}

const conversationIn = (agents: GuestsOptions['agents'], record: SeatRecord) =>
  agents.state().cones[record.agentId]?.conversation;

const newSeat = (
  { id, label, agentId, expiresAt, gates, work }: GuestDraft,
  at: number
): SeatRecord => ({
  ...(work === 'free' ? { work } : {}),
  id,
  label: cleanLabel(label),
  agentId,
  expiresAt,
  gates: { messages: gates.messages, tools: gates.tools },
  createdAt: at,
  epoch: 1,
  revoked: null,
});

function seated(
  { harness, agents }: Pick<GuestsOptions, 'harness' | 'agents'>,
  record: SeatRecord,
  using: Context
) {
  return harness.commit(async (tx) => {
    const start = await startNow(tx, conversationIn(agents, record));
    const doc = await tx.doc(GuestsDoc);
    if (seatIn(doc.seats, record.id)) return null;
    prune(doc.seats, record.createdAt);
    doc.seats[record.id] = copy({ ...record, start });
    (await tx.doc(FileTrustDoc)).guests ??= record.createdAt;
    return copy(doc.seats);
  }, using);
}

async function withdrawQueued(
  harness: GuestsOptions['harness'],
  agents: GuestsOptions['agents'],
  record: SeatRecord,
  using: Context
) {
  const conversation = await agents.conversation(record.agentId, using);
  if (!conversation) return;
  const queued = await harness.commit(
    async (tx) =>
      (await tx.doc(InboxDoc, conversation.id)).items
        .filter((item) => {
          const entry = item.entry as { kind?: string; data?: { seat?: unknown } } | undefined;
          return entry?.kind === GUEST_INPUT_KIND && entry.data?.seat === record.id;
        })
        .map((item) => item.id),
    using
  );
  for (const id of queued) await harness.abortSubmission(id, using, conversation.id);
}

async function deliver(
  record: SeatRecord,
  text: string,
  requestId: string,
  options: GuestsOptions,
  using: Context
): Promise<Proposed | undefined> {
  const conversation = await options.agents.conversation(record.agentId, using);
  if (!conversation) return unanswered('gone');
  const data: GuestInput = { seat: record.id, name: record.label, approval: null };
  const tools = await options.accounts?.told(record);
  return options.harness.commit(async (tx): Promise<Proposed | undefined> => {
    if ((await tx.doc(LiveDoc, conversation.id)).run) return undefined;
    if ((await tx.doc(InboxDoc, conversation.id)).items.length) return undefined;
    const submitted = await conversation.admit(tx, {
      type: 'input',
      content: guestContent(record.label, text, tools),
      whenBusy: 'followUp',
      entry: { kind: GUEST_INPUT_KIND, data: { ...data } },
      requestId,
    });
    const id = String(submitted);
    const kept = seatIn((await tx.doc(GuestsDoc)).seats, record.id);
    if (kept && !kept.submissions?.some((entry) => entry.id === id))
      kept.submissions = [
        ...(kept.submissions ?? []),
        { id, approval: null, tools: record.gates.tools },
      ].slice(-KEPT_SUBMISSIONS);
    return { state: 'submitted', submissionId: id, reason: null };
  }, using);
}

async function withdrawAll(
  { harness, agents, approvals }: GuestsOptions,
  record: SeatRecord,
  now: () => number,
  using: Context
): Promise<void> {
  await withdrawQueued(harness, agents, record, using);
  await harness.commit(async (tx) => {
    const doc = await tx.doc(GuestReviewsDoc);
    for (const review of liveReviews(doc, record.id))
      if (review.state === 'queued' || review.state === 'approved') {
        endReview(review, 'withdrawn', 'revoked', now());
        await told(tx, review);
      }
  }, using);
  await approvals?.withdrawSeat(record.id, using);
}

async function leave(options: GuestsOptions, record: SeatRecord, context: Context) {
  if (!options.accounts?.active) return;
  await stopRuns(options, record.id, context).catch(warned);
  await options.accounts.ended(record, context).catch(warned);
}

async function stopRuns(
  { harness, agents }: Pick<GuestsOptions, 'harness' | 'agents'>,
  seat: string,
  using: Context
): Promise<void> {
  const { cones, scoops } = agents.state();
  for (const { conversation } of [
    ...Object.values(cones),
    ...Object.values(scoops).filter(alive),
  ]) {
    const id = conversation as ConversationId;
    const { run } = (await harness.snapshot(LiveDoc, id, using)) ?? {};
    if (!run || !(await runTaints(harness, id, using)).some((taint) => taint.seat === seat))
      continue;
    await harness.abortTask(run.taskId, using);
    await harness.waitForTask(run.taskId, using);
    const left = (await harness.snapshot(InboxDoc, id, using))?.items ?? [];
    if (left.some(({ mode }) => mode !== 'write'))
      await (await harness.conversation(id, using))?.submit({ type: 'continue' }, using);
  }
}

type Prepared = { text: string; requestId: string; cut: boolean };

export async function prepare(
  record: SeatRecord,
  request: ProposeRequest,
  signal?: AbortSignal
): Promise<Prepared | Proposed> {
  const text = typeof request?.text === 'string' ? request.text.trim() : '';
  if (!text) return unanswered('empty');
  if (text.length > MAX_PROPOSAL) return unanswered('too-long');
  const asked =
    typeof request.requestId === 'string' &&
    request.requestId &&
    request.requestId.length <= MAX_REQUEST
      ? request.requestId
      : crypto.randomUUID();
  const requestId = `${GUEST_REQUEST}${record.id}:${asked}`;
  if (!wellFormedId(requestId)) return unanswered('request-id');
  await scrubHold().ready(signal);
  const { value, exact } = await scrubExact([text], { signal });
  return { text: value[0] as string, requestId, cut: !exact };
}

export async function place(
  record: SeatRecord,
  prepared: Prepared,
  options: GuestsOptions,
  using: Context,
  at: number
): Promise<Proposed> {
  const gate = record.gates.messages;
  const open = gate === 'off';
  const direct = open && (await deliver(record, prepared.text, prepared.requestId, options, using));
  if (direct) return direct;
  const { reviews } = options;
  if (!reviews || !options.approvals) return unanswered('unavailable');
  const conversation = await options.agents.conversation(record.agentId, using);
  if (!conversation) return unanswered('gone');
  return options.harness.commit(async (tx): Promise<Proposed> => {
    const doc = await tx.doc(GuestReviewsDoc);
    const again = Object.values(doc.reviews).find(
      (review) => review.seat === record.id && review.request === prepared.requestId
    );
    if (again) return { state: 'queued', submissionId: null, review: again.id, reason: null };
    if (liveReviews(doc, record.id).length > MAX_QUEUED) return unanswered('overflow');
    const id = `apr-${crypto.randomUUID()}`;
    const task = await tx.createTask(
      reviews.task,
      { review: id },
      { ownership: { kind: 'conversation' }, conversationId: conversation.id, background: true }
    );
    doc.reviews[id] = {
      id,
      seat: record.id,
      agentId: record.agentId,
      label: record.label,
      text: prepared.text,
      cut: prepared.cut,
      request: prepared.requestId,
      tier: gate,
      tools: record.gates.tools,
      n: doc.next,
      task: Number(task),
      state: 'queued',
      reason: null,
      createdAt: at,
      decidedAt: null,
      submissionId: null,
      ended: false,
      conversation: Number(conversation.id),
      ...(open ? { told: true } : {}),
    };
    doc.next += 1;
    pruneReviews(doc);
    const queued: Proposed = { state: 'queued', submissionId: null, review: id, reason: null };
    if (open) return queued;
    const asked: GuestAsked = {
      seat: record.id,
      name: record.label,
      review: id,
      text: prepared.text,
      at,
    };
    await tx.appendEntry(conversation.id, { kind: ASKED_KIND, data: { ...asked } });
    return queued;
  }, using);
}

function forgotten(
  harness: GuestsOptions['harness'],
  id: string,
  approval: string,
  using: Context
): Promise<{ removed: boolean }> {
  return harness.commit(async (tx) => {
    const record = seatIn((await tx.doc(GuestsDoc)).seats, id);
    if (!record) return { removed: false };
    const tools = record.alwaysTools ?? [];
    const captures = record.alwaysCaptures ?? [];
    const keptTools = tools.filter((rule) => rule.approval !== approval);
    const keptCaptures = captures.filter((rule) => rule.approval !== approval);
    if (keptTools.length + keptCaptures.length === tools.length + captures.length)
      return { removed: false };
    record.alwaysTools = keptTools;
    record.alwaysCaptures = keptCaptures;
    return { removed: true };
  }, using);
}

function keyedLine() {
  const locks = new Map<string, Promise<unknown>>();
  return <T>(id: string, run: () => Promise<T>): Promise<T> => {
    const next = (locks.get(id) ?? Promise.resolve()).then(run, run);
    const settled = next.catch(() => undefined);
    locks.set(id, settled);
    void settled.then(() => {
      if (locks.get(id) === settled) locks.delete(id);
    });
    return next;
  };
}

function replaceSeats(records: Record<string, SeatRecord>, seats: GuestsState['seats']) {
  for (const id of Object.keys(records)) delete records[id];
  Object.assign(records, copy(seats));
}

const pendingIn =
  (
    approvals: GuestsOptions['approvals'],
    reviews: { readonly value: ReviewsState | null | undefined }
  ) =>
  (id: string): number =>
    (approvals?.state.value ?? []).filter((item) => ofSeat(item, id) && item.state === 'pending')
      .length + liveReviews(reviews.value, id).filter((review) => review.state === 'queued').length;

function shownSeats(
  records: Record<string, SeatRecord>,
  links: ReadonlyMap<string, number>,
  at: number,
  pendingOf: (id: string) => number,
  paused: Paused = {},
  workOf: (record: SeatRecord) => GuestWork = () => ({ state: 'asks' })
): GuestSeat[] {
  return Object.values(records)
    .filter((record) => liveSeat(record, at))
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
    .map((record) => ({
      id: record.id,
      label: record.label,
      agentId: record.agentId,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      gates: { ...record.gates },
      connected: (links.get(record.id) ?? 0) > 0,
      pending: pendingOf(record.id),
      ...(paused[record.id] === undefined ? {} : { paused: paused[record.id] }),
      work: pausedWork(workOf(record), paused[record.id]),
      alwaysTools: (record.alwaysTools ?? []).map(({ argumentsHash: _hash, ...rule }) => rule),
      alwaysCaptures: (record.alwaysCaptures ?? []).map((rule) => ({ ...rule })),
    }));
}

function openedSeats(
  { harness, agents, left }: Pick<GuestsOptions, 'harness' | 'agents' | 'left'>,
  at: number,
  using: Context
): Promise<Record<string, SeatRecord>> {
  return harness.commit(async (tx) => {
    await tx.doc(GuestReviewsDoc);
    const seats = (await tx.doc(GuestsDoc)).seats;
    for (const record of Object.values(seats)) {
      if (record.running !== undefined && !left) record.held = 'crash';
      delete record.running;
      if (!record.start && liveSeat(record, at))
        record.start = await startAt(tx, conversationIn(agents, record), record.createdAt);
    }
    return Object.assign(Object.create(null), copy(seats));
  }, using);
}

async function loadSeats(options: GuestsOptions, at: number, context: Context) {
  const records = await openedSeats(options, at, context);
  const migration = withCancel(context);
  void migrateRules(options.harness, records, migration.context).catch(() => undefined);
  return { records, stopMigration: migration.cancel };
}

async function migrateRules(
  harness: GuestsOptions['harness'],
  records: Record<string, SeatRecord>,
  context: Context
) {
  await scrubHold().ready(context.abortSignal);
  const changes = await Promise.all(
    Object.values(records).map(async (record) => {
      const before = record.alwaysTools ?? [];
      const after = await sealedRules(before, context.abortSignal);
      return after ? { seat: record.id, before, after } : null;
    })
  );
  if (!changes.some(Boolean)) return;
  await harness.commit(async (tx) => {
    const doc = await tx.doc(GuestsDoc);
    for (const change of changes)
      if (change) {
        const record = seatIn(doc.seats, change.seat);
        if (record?.alwaysTools)
          record.alwaysTools = record.alwaysTools.map((rule) => {
            const at = change.before.findIndex(
              (old) => !old.argumentsHash && JSON.stringify(old) === JSON.stringify(rule)
            );
            return at < 0 ? rule : (change.after[at] as typeof rule);
          });
      }
  }, context);
}

const revokedAt = (record: SeatRecord, at: number) =>
  Object.assign(record, {
    revoked: at,
    epoch: record.epoch + 1,
    alwaysTools: [],
    alwaysCaptures: [],
  });

const seatNames = ({
  label,
  agentId,
  paused,
  work,
}: Pick<GuestSeat, 'label' | 'agentId' | 'paused' | 'work'>) => ({
  label,
  agentId,
  ...(paused === undefined ? {} : { paused }),
  ...(work?.state === 'held' ? { work } : {}),
});

async function openedSeat(
  record: SeatRecord,
  links: Map<string, number>,
  at: number,
  signal?: AbortSignal
): Promise<GuestSeat> {
  const [seat] = shownSeats({ [record.id]: record }, links, at, () => 0);
  try {
    await scrubHold().ready(signal);
    return {
      ...(seat as GuestSeat),
      ...(await scrubValues(seatNames(seat as GuestSeat), { signal })),
    };
  } catch {
    return maskedSeat(seat as GuestSeat);
  }
}

function maskedSeat(seat: GuestSeat): GuestSeat {
  const { id, createdAt, expiresAt, connected, pending, gates, work } = seat;
  return {
    work: work?.state === 'held' ? { ...work, why: WAITING } : (work as GuestWork),
    id,
    createdAt,
    expiresAt,
    connected,
    pending,
    gates,
    label: WAITING,
    agentId: WAITING,
    ...(seat.paused === undefined ? {} : { paused: WAITING }),
    alwaysTools: seat.alwaysTools.map(({ approval, at }) => ({
      approval,
      at,
      by: null,
      tool: OMITTED,
      arguments: OMITTED,
    })),
    alwaysCaptures: seat.alwaysCaptures.map(({ approval, at, what, mode }) => ({
      approval,
      at,
      by: null,
      what,
      mode,
    })),
  };
}

function guestPanel(floor: Floor | undefined, shown: () => GuestSeat[], context: Context) {
  const seats = createState<GuestSeat[]>([]);
  const cache = displayCache(shownRules);
  const names = displayCache((rows: readonly ReturnType<typeof seatNames>[], signal) =>
    scrubValues(rows, { signal })
  );
  const panel = new Projection(
    floor,
    async (rows: GuestSeat[], signal) => {
      const [rules, labels] = await Promise.all([
        cache.read(
          rows.flatMap((seat) => seat.alwaysTools),
          signal
        ),
        names.read(rows.map(seatNames), signal),
      ]);
      let end = 0;
      return rows.map((seat, i) => {
        const start = end;
        end += seat.alwaysTools.length;
        return { ...seat, ...labels[i], alwaysTools: rules.slice(start, end) };
      });
    },
    {
      retain: (clean) => seats.replace(context, clean),
      mask: () => seats.replace(context, seats.value.map(maskedSeat)),
    },
    () => {
      cache.clear();
      names.clear();
    }
  );
  const recount = () => {
    const rows = shown();
    panel.set(rows);
    if (floor?.value.needed === false && rows.every((seat) => !seat.alwaysTools.length))
      seats.replace(context, rows);
  };
  return { seats, panel, recount };
}

function reviewPanel(floor: Floor | undefined, reviews: State<ReviewsState>, context: Context) {
  const shown = createState<ReviewsState>({ next: reviews.value.next, reviews: {} });
  let said = new Map<string, string>();
  let life = new AbortController();
  let stamp = '';
  const plain = () => (floor ? floor.value.needed === false : !scrubbing());
  const settle = (generation: Map<string, string>, raw: string, text: string) => {
    if (generation !== said || !said.has(raw) || life.signal.aborted) return;
    said.set(raw, text);
    publish();
  };
  const text = (raw: string, used: Set<string>): string => {
    if (plain()) return raw;
    used.add(raw);
    const known = said.get(raw);
    if (known !== undefined) return known;
    said.set(raw, WAITING);
    const generation = said;
    const { signal } = life;
    scrubHold()
      .ready(signal)
      .then(() => scrubValues(raw, { signal }))
      .then(
        (value) => settle(generation, raw, value),
        () => settle(generation, raw, UNSCRUBBED)
      );
    return WAITING;
  };
  const publish = () => {
    const used = new Set<string>();
    const rows = Object.values(reviews.value.reviews).map((review): [string, Review] => [
      review.id,
      {
        ...review,
        text: text(review.text, used),
        reason: review.reason === null ? null : text(review.reason, used),
      },
    ]);
    for (const raw of [...said.keys()]) if (!used.has(raw)) said.delete(raw);
    shown.replace(context, { ...reviews.value, reviews: Object.fromEntries(rows) });
  };
  const offFloor = floor?.subscribe(({ version, needed }) => {
    const next = `${version}:${needed}`;
    if (next === stamp) return;
    stamp = next;
    life.abort();
    life = new AbortController();
    said = new Map();
    publish();
  });
  const off = reviews.subscribe(publish);
  return {
    shown,
    close() {
      off();
      offFloor?.();
      life.abort();
    },
  };
}

async function settled(
  { agents, accounts }: Pick<GuestsOptions, 'agents' | 'accounts'>,
  guests: Pick<Guests, 'revoke'>,
  records: () => SeatRecord[],
  now: () => number,
  context: Context
): Promise<() => void> {
  const end = (id: string) => guests.revoke(id, context).then(() => undefined, warned);
  const resting = new Set<string>();
  const coneless = () => {
    const { cones, frozen } = agents.state();
    const kept = new Set(Object.values(frozen ?? {}).map(({ cone }) => cone));
    for (const record of records()) {
      if (!liveSeat(record, now())) continue;
      if (cones[record.agentId]) resting.delete(record.id);
      else if (!kept.has(record.agentId)) void end(record.id);
      else if (!resting.has(record.id)) {
        resting.add(record.id);
        void accounts?.rest(record).catch(warned);
      }
    }
  };
  const off = agents.onChange(coneless);
  coneless();
  const past = await accounts?.begin(records(), context).catch(warned);
  for (const id of past ?? []) await end(id);
  return off;
}

const joining =
  (links: Map<string, number>, recount: () => void) =>
  (id: string): (() => void) => {
    links.set(id, (links.get(id) ?? 0) + 1);
    recount();
    let left = false;
    return () => {
      if (left) return;
      left = true;
      links.set(id, (links.get(id) ?? 1) - 1);
      recount();
    };
  };

async function openSeat(
  draft: GuestDraft,
  at: number,
  {
    options,
    records,
    policy,
  }: { options: GuestsOptions; records: Record<string, SeatRecord>; policy: GuestPolicy },
  using: Context
): Promise<{ error: string } | { record: SeatRecord; kept: GuestsState['seats'] }> {
  const error = checkDraft(draft, at, policy);
  if (error) return { error };
  if (!options.agents.state().cones[draft.agentId])
    return { error: `There is no cone ${draft.agentId}.` };
  const others = Object.keys(records).filter((id) => id !== draft.id);
  const taken = await options.accounts?.taken(draft.id, others);
  const record = newSeat(draft, at);
  const kept = taken ? null : await seated(options, record, using);
  return kept ? { record, kept } : { error: 'That guest seat already exists.' };
}

export async function createGuests(options: GuestsOptions): Promise<Guests> {
  const { harness, agents } = options;
  const now = options.now ?? Date.now;
  const context = options.context ?? BACKGROUND_CONTEXT;
  const guestPolicy = () => options.policy?.current().guests ?? DEFAULT_GUEST_POLICY;
  const { records, stopMigration } = await loadSeats(options, now(), context);
  const seatsWatch = await harness.watchDoc(GuestsDoc, context);
  if (!seatsWatch) throw new Error('guests document is missing');
  const reviewsWatch = await harness.watchDoc(GuestReviewsDoc, context);
  if (!reviewsWatch) throw new Error('guest reviews document is missing');
  const reviews = createState<ReviewsState>(copy(reviewsWatch.value));
  const shownReviews = reviewPanel(options.floor, reviews, context);
  const links = new Map<string, number>();
  const ended = new Set<(id: string) => void>();
  const gone = new Map<string, Promise<void>>();
  const { accounts, approvals } = options;
  const working = freeWork({
    accounts,
    policy: guestPolicy,
    policies: options.policy?.state,
    write: (change) => write(change),
    now,
  });
  const shown = () =>
    shownSeats(
      records,
      links,
      now(),
      pendingIn(approvals, reviews),
      accounts?.paused.value,
      working.shown
    );
  const { seats, panel, recount } = guestPanel(options.floor, shown, context);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const locked = keyedLine();
  let begun = false;
  const end = (id: string, using: Context = context): Promise<void> => {
    const going = gone.get(id);
    if (going !== undefined) return going;
    const record = records[id] as SeatRecord;
    const withdrawn = locked(id, () => withdrawAll(options, record, now, using));
    const left = () => leave(options, record, context);
    const failed = (error: unknown) => left().then(() => Promise.reject(error));
    const cleaning = begun ? withdrawn.then(left, failed) : withdrawn;
    gone.set(id, cleaning);
    for (const listener of [...ended]) listener(id);
    return cleaning;
  };
  const publish = () => {
    const at = now();
    for (const record of Object.values(records))
      if (!liveSeat(record, at)) void end(record.id).catch(() => undefined);
    recount();
    if (timer) clearTimeout(timer);
    timer = undefined;
    const next = Math.min(
      ...Object.values(records)
        .filter((record) => liveSeat(record, at) && record.expiresAt !== null)
        .map((record) => record.expiresAt as number)
    );
    if (Number.isFinite(next))
      timer = setTimeout(publish, Math.min(Math.max(0, next - at), LONGEST_TIMER));
  };
  replaceSeats(records, seatsWatch.value.seats);
  publish();
  begun = true;
  seatsWatch.start(async (call) => {
    if (call.kind !== 'value') return;
    replaceSeats(records, call.value.seats);
    publish();
  });
  const write = (change: (seats: Record<string, SeatRecord>) => SeatRecord | undefined) =>
    harness.commit(async (tx) => {
      const doc = await tx.doc(GuestsDoc);
      const changed = change(doc.seats);
      return changed ? copy(changed) : undefined;
    }, context);
  const offPending = approvals?.state.subscribe(recount);
  const offPaused = accounts?.paused.subscribe(recount);
  const offReviews = reviews.subscribe(recount);
  const offWorking = working.watch(recount);
  reviewsWatch.start(async (call) => {
    if (call.kind === 'value') reviews.replace(context, copy(call.value));
  });
  options.reviews?.bind({
    approvals: options.approvals as NonNullable<GuestsOptions['approvals']>,
    agents,
    line: locked,
    alwaysAllowed: () => guestPolicy().always.messages,
    told: async (seat) => options.accounts?.told(seat),
  });
  const current = (guest: GuestPrincipal) => {
    const record = records[guest.id];
    return record && liveSeat(record, now()) && record.epoch === guest.epoch ? record : undefined;
  };
  const guests: Guests = {
    seats,
    reviews,
    shownReviews: shownReviews.shown,
    async open(draft, using) {
      const at = now();
      const made = await openSeat(draft, at, { options, records, policy: guestPolicy() }, using);
      if ('error' in made) return { seat: null, error: made.error };
      replaceSeats(records, made.kept);
      publish();
      return { seat: await openedSeat(made.record, links, at, using.abortSignal), error: null };
    },
    async revoke(id, using) {
      const at = now();
      const ending = seatIn(records, id);
      if (ending?.revoked === null) await options.accounts?.ending(ending, using).catch(warned);
      const changed = await write((all) => {
        const record = seatIn(all, id);
        if (!record || record.revoked !== null) return undefined;
        return revokedAt(record, at);
      });
      if (!changed) return { revoked: false };
      records[id] = changed;
      const ended = end(id, using);
      publish();
      await ended;
      return { revoked: true };
    },
    forgetAlways: (id, approval, using) => forgotten(harness, id, approval, using),
    admit(id, label) {
      const record = records[id];
      if (!record || !liveSeat(record, now()) || record.label !== cleanLabel(label)) return null;
      return { id: record.id, name: record.label, epoch: record.epoch };
    },
    record: (id) => records[id],
    current,
    joined: joining(links, recount),
    onEnd(listener) {
      ended.add(listener);
      return () => ended.delete(listener);
    },
    async propose(guest, request, using) {
      const record = current(guest);
      if (!record) return unanswered('revoked');
      const prepared = await prepare(record, request, using.abortSignal);
      if ('state' in prepared) return prepared;
      return locked(record.id, async () => {
        const still = current(guest);
        return still ? place(still, prepared, options, using, now()) : unanswered('revoked');
      });
    },
    policy: guestPolicy,
    offer: working.offer,
    free: working.free,
    work: (id, work) => working.choose(id, work),
    dispose() {
      offWorking();
      stopMigration();
      for (const closed of [panel, shownReviews]) closed.close();
      if (timer) clearTimeout(timer);
      offPending?.();
      offPaused?.();
      offReviews();
      void seatsWatch.stop();
      void reviewsWatch.stop();
      ended.clear();
      offAgents();
    },
  };
  const offAgents = await settled(options, guests, () => Object.values(records), now, context);
  return guests;
}
