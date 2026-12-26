import type { Context } from '@earendil-works/chord/context';
import { awaitWithContext, BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import {
  type ConversationId,
  defineDoc,
  defineExtension,
  type Extension,
  GenerationTask,
  type Harness,
  type HookApi,
  hook,
  LiveDoc,
  type SubmissionId,
  type TaskId,
  type ToolHookCall,
  ToolTask,
  wrapSection,
} from '@earendil-works/pi-durable';
import { canonical, scrubbedArguments, shownArguments, summaryOf } from '../approvals/arguments.ts';
import type { Approval, Approvals } from '../approvals/index.ts';
import { type ApprovalRequester, REASONS, scoopTier } from '../approvals/record.ts';
import { boundedDeltas } from '../checkpoints.ts';
import { mcpTool } from '../dreams/allow.ts';
import { withoutIntent } from '../intent/said.ts';
import { MCP_SECTION } from '../mcp/allow.ts';
import type { GuestAccounts } from './accounts.ts';
import { GATED_KIND, type GatedCall, TAINTED_KIND } from './attribution.ts';
import { type Asked, type FileMemo, GUEST_FILE_MEMO, guestReads } from './files.ts';
import { type GuestPolicy, gateKind, gateRefusal } from './policy.ts';
import { type AlwaysTool, GuestsDoc, isGate, liveSeat, type SeatRecord, seatIn } from './seats.ts';

export const GUEST_GUARD = 'slicc-guest-guard';
export const GUEST_REQUEST = 'guest:';
export const LICK_REQUEST = 'lick:';
export const GUEST_TOOL_MEMO = 'slicc.guest-tool';
export const GUEST_GATED_MEMO = 'slicc.guest-gated';
export const GUEST_TAKEN_MEMO = 'slicc.guest-taken';
export { SUMMARY_LENGTH } from '../approvals/arguments.ts';

export const GATE_REASONS = {
  unknown:
    'A guest started this run, and its seat names no review for tool calls that this agent knows.',
  ended: "A guest started this run, and that guest's seat has ended.",
  rejected: 'The owner declined this tool call in a run a guest started.',
  judged: 'The automatic check declined this tool call in a run a guest started',
  unanswered: 'Nobody approved this tool call in a run a guest started in time.',
  unroutable: "The cone can't review a tool call it is itself waiting on.",
  withdrawn: 'The review of this tool call was withdrawn.',
  several:
    "This run has messages of two guests, so its tool calls don't run. Ask again in a new one.",
  outdated: "This SLICC can't run a guest's tools yet. Reload SLICC to update it.",
  tool: "This tool isn't available in a run a guest started.",
  paused: 'Tools for guests are paused. The owner can see why.',
} as const;

export type GuestWork = Pick<
  GuestAccounts,
  'active' | 'refusal' | 'asked' | 'file' | 'takenBack' | 'toldBack'
>;

export interface GateHost {
  accounts?: GuestWork | undefined;
  approvals: Pick<Approvals, 'state' | 'request' | 'settled' | 'withdraw'>;
  policy(): GuestPolicy;
  free?(seat: string, tool: string): Promise<boolean>;
  now?: () => number;
}

export interface GuestToolGate {
  readonly extension: Extension;
  bind(host: GateHost): void;
}

type Held = Pick<Harness, 'submission' | 'commit' | 'waitForTask' | 'snapshot'>;

type Taint = { seat: SeatRecord | null; tier: string };

export type Work = { seat: SeatRecord } | { why: string };

export function workOf(seats: readonly (SeatRecord | null | undefined)[], at: number): Work {
  const [seat, ...others] = new Map(seats.map((one) => [one?.id, one])).values();
  if (others.length) return { why: GATE_REASONS.several };
  if (!seat) return { why: GATE_REASONS.unknown };
  return liveSeat(seat, at) ? { seat } : { why: GATE_REASONS.ended };
}

type Ready =
  | { why: string; file?: undefined; seat?: undefined }
  | { why?: undefined; file?: Asked; seat: SeatRecord }
  | undefined;

type Started = { inputs: readonly SubmissionId[]; taints: Taint[]; direct: boolean };

const wholly = (inputs: readonly SubmissionId[], { submissions = [] }: SeatRecord): boolean => {
  const own = new Set(submissions.map(({ id }) => id));
  return inputs.length > 0 && inputs.every((id) => own.has(String(id)));
};

type TakenBack = { names: string[]; text: string };

async function toldOnce(
  accounts: Pick<GuestWork, 'takenBack' | 'toldBack'>,
  seat: SeatRecord,
  api: Pick<HookApi, 'memo'>,
  context: Context
): Promise<string | undefined> {
  const known = await api.memo<TakenBack>(GUEST_TAKEN_MEMO, context);
  const { names, text } = known ?? (await accounts.takenBack(seat));
  if (!names.length) return undefined;
  await api.memo<TakenBack>(GUEST_TAKEN_MEMO, { names: [...names], text }, context);
  await accounts.toldBack(seat, names);
  return text;
}

export { canonical, scrubbedArguments, summaryOf };

export async function argumentsHash(args: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(args));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function sealedRules(
  rules: readonly AlwaysTool[],
  signal?: AbortSignal
): Promise<AlwaysTool[] | null> {
  if (rules.every((rule) => rule.argumentsHash)) return null;
  return Promise.all(
    rules.map(async (rule) =>
      rule.argumentsHash
        ? rule
        : {
            ...rule,
            argumentsHash: await argumentsHash(rule.arguments),
            arguments: await shownArguments(rule.arguments, { signal }),
          }
    )
  );
}

const SCOOP_SAID: Record<string, (name: string) => string> = {
  [REASONS.noScoop]: (name) => `there is no scoop ${name} in this cone to review it.`,
  [REASONS.scoopStopped]: (name) => `the scoop ${name} is stopped, so it can't review it.`,
  [REASONS.scoopAsked]: (name) =>
    `the scoop ${name} can't review a call that asks something of it.`,
  [REASONS.scoopUndecided]: (name) => `the scoop ${name} ended its review without deciding.`,
  [REASONS.tooLong]: (name) => `the request is too long for the scoop ${name} to read whole.`,
  [REASONS.unreadable]: (name) => `the scoop ${name} can't read it whole.`,
  [REASONS.scoopStale]: (name) =>
    `the scoop ${name} was asked about it in an older form, so its answer wasn't taken.`,
};

function scoopReason(item: Approval): string | null {
  const name = item.tier.slice('scoop:'.length);
  if (item.decidedBy?.startsWith('scoop:'))
    return `The scoop ${name} declined this tool call in a run a guest started${item.reason ? `: ${item.reason}` : '.'}`;
  const said = SCOOP_SAID[item.reason ?? ''];
  return said ? `A guest started this run, and ${said(name)}` : null;
}

export function reasonOf(item: Approval): string {
  const scooped = item.state === 'rejected' && scoopTier(item.tier) ? scoopReason(item) : null;
  if (scooped) return scooped;
  if (item.state === 'rejected' && item.decidedBy === 'judge')
    return item.verdict
      ? `${GATE_REASONS.judged}: ${item.verdict.reason}`
      : `${GATE_REASONS.judged}.`;
  if (item.state === 'rejected')
    return item.reason && item.reason !== REASONS.unknownAnswer
      ? `${GATE_REASONS.rejected} ${item.reason}`
      : GATE_REASONS.rejected;
  if (item.state === 'withdrawn') return GATE_REASONS.withdrawn;
  if (item.reason === REASONS.unknownTier) return GATE_REASONS.unknown;
  if (item.reason === REASONS.unroutable) return GATE_REASONS.unroutable;
  return GATE_REASONS.unanswered;
}

export async function gatedRun(
  api: { memo<T extends JsonValue>(name: string, context: Context): Promise<T | undefined> },
  context: Context
): Promise<boolean> {
  return (await api.memo<boolean>(GUEST_GATED_MEMO, context)) === true;
}

export type InheritedTaint = { seat: string | null; tier: string };

export const GuestTaintDoc = defineDoc<{ taints: InheritedTaint[] }>({
  kind: 'slicc.guest-taint',
  checkpointWhen: boundedDeltas,
  version: 1,
  scope: 'conversation',
  history: 'rewindable',
  fork: 'asOf',
  initial: () => ({ taints: [] }),
});

export const LickTaintDoc = defineDoc<{ licks: Record<string, InheritedTaint[]> }>({
  kind: 'slicc.lick-taint',
  checkpointWhen: boundedDeltas,
  version: 1,
  scope: 'session',
  initial: () => ({ licks: {} }),
});

type TaintReader = Pick<Harness, 'submission' | 'snapshot'>;

export async function lickTaints(
  inputs: readonly SubmissionId[],
  licks: Readonly<Record<string, InheritedTaint[]>>,
  harness: Pick<Harness, 'submission'>,
  context: Context
): Promise<InheritedTaint[]> {
  if (!Object.keys(licks).length) return [];
  const found: InheritedTaint[] = [];
  for (const id of inputs) {
    const record = await (await harness.submission(id, context))?.status(context);
    const request = record?.requestId ?? '';
    const lick = request.slice(LICK_REQUEST.length);
    if (request.startsWith(LICK_REQUEST) && Object.hasOwn(licks, lick))
      found.push(...(licks[lick] ?? []));
  }
  return distinctTaints(found);
}

export async function runTaints(
  harness: TaintReader,
  conversationId: ConversationId,
  context: Context
): Promise<InheritedTaint[]> {
  const live = await harness.snapshot(LiveDoc, conversationId, context);
  const inputs = live?.run?.inputs ?? [];
  const inherited = (await harness.snapshot(GuestTaintDoc, conversationId, context))?.taints ?? [];
  const seats = (await harness.snapshot(GuestsDoc, context))?.seats ?? {};
  const found = inputs.length ? await taintsOf(inputs, seats, harness, context) : [];
  const licks = (await harness.snapshot(LickTaintDoc, context))?.licks ?? {};
  return distinctTaints([
    ...found.map((taint) => ({ seat: taint.seat?.id ?? null, tier: taint.tier })),
    ...inherited,
    ...(await lickTaints(inputs, licks, harness, context)),
  ]);
}

export const guestStore =
  (harness: () => TaintReader | undefined) =>
  async (
    { conversationId }: { conversationId: ConversationId },
    context: Context
  ): Promise<string | null> => {
    const held = harness();
    const taints = held ? await runTaints(held, conversationId, context) : [{ seat: null }];
    if (!taints.length) return null;
    return `seat:${[...new Set(taints.map(({ seat }) => seat ?? ''))].sort().join(',')}`;
  };

const unlisted = (harness: () => TaintReader | undefined) =>
  wrapSection(MCP_SECTION, (inner) => ({
    ...inner,
    async render(input, context) {
      const apart = await guestStore(harness)(input, context).catch(() => 'seat:');
      return apart === null ? inner.render(input, context) : undefined;
    },
  }));

const taintKey = (taint: InheritedTaint) => `${taint.seat}\n${taint.tier}`;

export function distinctTaints(taints: readonly InheritedTaint[]): InheritedTaint[] {
  const kept = new Map<string, InheritedTaint>();
  for (const taint of taints) kept.set(taintKey(taint), taint);
  return [...kept.values()];
}

const isTaint = (value: unknown): value is InheritedTaint => {
  const taint = value as Partial<InheritedTaint> | null;
  return (
    typeof taint === 'object' &&
    taint !== null &&
    (taint.seat === null || typeof taint.seat === 'string') &&
    typeof taint.tier === 'string'
  );
};

export function markedTaints(data: unknown): InheritedTaint[] | undefined {
  const taints = (data as { taints?: unknown } | null | undefined)?.taints;
  return Array.isArray(taints) && taints.length && taints.every(isTaint)
    ? taints.map(({ seat, tier }) => ({ seat, tier }))
    : undefined;
}

function inheritedTaints(
  inherited: readonly InheritedTaint[],
  seats: Readonly<Record<string, SeatRecord>>
): Taint[] {
  return inherited.map((taint) => ({
    seat: taint.seat === null ? null : (seatIn(seats, taint.seat) ?? null),
    tier: taint.tier,
  }));
}

export async function taintsOf(
  inputs: readonly SubmissionId[],
  seats: Readonly<Record<string, SeatRecord>>,
  harness: Pick<Harness, 'submission'>,
  context: Context
): Promise<Taint[]> {
  const found = new Map<string, Taint>();
  for (const id of inputs) {
    const seat = Object.values(seats).find((record) =>
      record.submissions?.some((entry) => entry.id === String(id))
    );
    const tier = seat?.submissions?.find((entry) => entry.id === String(id))?.tools;
    if (seat) {
      found.set(`${seat.id}\n${tier}`, { seat, tier: String(tier) });
      continue;
    }
    const submission = await harness.submission(id, context);
    const record = submission ? await submission.status(context) : undefined;
    if (record?.requestId?.startsWith(GUEST_REQUEST)) return [{ seat: null, tier: '' }];
  }
  return [...found.values()];
}

function settledEarly(
  seat: SeatRecord,
  tier: string,
  policy: GuestPolicy,
  at: number,
  tool: string,
  hash: string
): string | null {
  if (!policy.allowedToolGates.includes(gateKind(tier)))
    return gateRefusal("a guest's tool calls", policy.allowedToolGates);
  if (!liveSeat(seat, at)) return GATE_REASONS.ended;
  if (tier === 'off') return '';
  const kept = seat.alwaysTools?.some((rule) => rule.tool === tool && rule.argumentsHash === hash);
  return policy.always.tools && kept ? '' : null;
}

const requesterOf = ({ id, label }: SeatRecord, person: boolean): ApprovalRequester => ({
  kind: 'guest',
  name: label,
  seat: id,
  ...(person ? { guests: [id] } : {}),
});

function argumentsOf(call: ToolHookCall, file: Asked | undefined): Record<string, unknown> {
  const given = withoutIntent(call.name, call.arguments);
  return file ? { ...given, path: file.real ?? file.path } : given;
}

const ended = (status: string) => status === 'terminal' || status === 'completing';

export function taskWatcher(harness: () => Pick<Held, 'waitForTask'> | undefined) {
  const watched = new Set<string>();
  return (host: { approvals: Pick<Approvals, 'withdraw'> }, id: string, task: number) => {
    const held = harness();
    if (!held || watched.has(id)) return;
    watched.add(id);
    void held
      .waitForTask(task as unknown as TaskId, BACKGROUND_CONTEXT)
      .then((record) =>
        ended(record.state.status)
          ? host.approvals.withdraw(id, REASONS.aborted, BACKGROUND_CONTEXT)
          : undefined
      )
      .catch(() => undefined)
      .finally(() => watched.delete(id));
  };
}

async function started(held: Held, api: HookApi, context: Context): Promise<Started | undefined> {
  const live = await api.snapshot(LiveDoc, api.conversationId, context);
  const inputs = live?.run?.inputs ?? [];
  const inherited = (await api.snapshot(GuestTaintDoc, api.conversationId, context))?.taints ?? [];
  if (!inputs.length && !inherited.length) return undefined;
  const seats = (await api.snapshot(GuestsDoc, context))?.seats ?? {};
  const found = inputs.length ? await taintsOf(inputs, seats, held, context) : [];
  const licks = (await api.snapshot(LickTaintDoc, context))?.licks ?? {};
  const others = [...inherited, ...(await lickTaints(inputs, licks, held, context))];
  const taints = [...found, ...inheritedTaints(others, seats)];
  return taints.length ? { inputs, taints, direct: !others.length } : undefined;
}

export function guestToolGate(harness: () => Held | undefined): GuestToolGate {
  let resolveHost: (host: GateHost) => void = () => {};
  const bound = new Promise<GateHost>((resolve) => {
    resolveHost = resolve;
  });
  const watch = taskWatcher(harness);
  const remember = (seat: string, rule: AlwaysTool) =>
    (harness() as Held).commit(async (tx) => {
      const record = seatIn((await tx.doc(GuestsDoc)).seats, seat);
      if (!record || record.revoked !== null) return;
      const kept = (record.alwaysTools ?? []).filter(
        (entry) => entry.tool !== rule.tool || entry.argumentsHash !== rule.argumentsHash
      );
      record.alwaysTools = [...kept, rule];
    }, BACKGROUND_CONTEXT);
  const review = async (
    taint: Taint,
    call: ToolHookCall,
    api: HookApi,
    context: Context,
    file?: Asked
  ): Promise<string | undefined> => {
    const { seat } = taint;
    if (seat === null || !isGate(taint.tier)) return GATE_REASONS.unknown;
    const host = await awaitWithContext(bound, context);
    const policy = host.policy();
    const now = host.now ?? Date.now;
    const args = argumentsOf(call, file);
    const hash = await argumentsHash(canonical(args));
    const always = policy.always.tools;
    const early = file ? null : settledEarly(seat, taint.tier, policy, now(), call.name, hash);
    if (early !== null) return early || undefined;
    const id = await api.memo<string>(
      `${GUEST_TOOL_MEMO}:${seat.id}:${taint.tier}`,
      `apr-${crypto.randomUUID()}`,
      context
    );
    const task = Number(api.taskId);
    const { value: shown, exact } = await scrubbedArguments(args);
    const asked = await host.approvals.request(
      {
        id,
        kind: 'guest-tool',
        seat: seat.id,
        agentId: seat.agentId,
        requester: requesterOf(seat, file !== undefined),
        tier: taint.tier,
        detail: {
          tool: call.name,
          summary: summaryOf(shown),
          arguments: canonical(shown),
          task,
        },
        ...(exact ? {} : { cut: true }),
      },
      BACKGROUND_CONTEXT
    );
    watch(host, id, task);
    const live = async () =>
      liveSeat(seatIn((await api.snapshot(GuestsDoc, context))?.seats, seat.id), now());
    if (!(await live())) {
      await host.approvals.withdraw(id, REASONS.revoked, BACKGROUND_CONTEXT);
      return GATE_REASONS.ended;
    }
    const item = asked.state === 'pending' ? await host.approvals.settled(id, context) : asked;
    if (item.state !== 'approved') return reasonOf(item);
    if (!(await live())) return GATE_REASONS.ended;
    if (file) await api.memo<FileMemo>(GUEST_FILE_MEMO, { ...file, seat: seat.id }, context);
    else if (item.answer === 'always' && always)
      await remember(seat.id, {
        approval: item.id,
        tool: call.name,
        argumentsHash: hash,
        arguments: canonical(shown),
        by: item.decidedBy,
        at: item.decidedAt ?? now(),
      });
    return undefined;
  };
  const ready = async (
    taints: readonly Taint[],
    call: ToolHookCall,
    api: HookApi,
    context: Context
  ): Promise<Ready> => {
    const { accounts, now = Date.now } = await awaitWithContext(bound, context);
    if (!accounts?.active) return undefined;
    const work = workOf(
      taints.map(({ seat }) => seat),
      now()
    );
    if ('why' in work) return work;
    const why =
      (await accounts.refusal(work.seat, call.name, context)) ??
      (await toldOnce(accounts, work.seat, api, context));
    if (why !== undefined) return { why };
    if (call.name !== 'read') return work;
    const file = await accounts.asked(work.seat, call.arguments.path, context);
    if (!file) return work;
    return 'why' in file ? file : { file, seat: work.seat };
  };
  const marked = async (conversationId: ConversationId, context: Context) => {
    const held = harness();
    const taints = held ? await runTaints(held, conversationId, context) : [];
    if (!held || !taints.length) return;
    await held.commit(async (tx) => {
      const query = { conversationId, order: 'descending' as const };
      const [newest] = (await tx.scanEntries(query, 1)).items;
      const kept = newest?.kind === TAINTED_KIND ? markedTaints(newest.data) : undefined;
      const known = new Set((kept ?? []).map(taintKey));
      if (!kept || taints.some((taint) => !known.has(taintKey(taint))))
        await tx.appendEntry(conversationId, { kind: TAINTED_KIND, data: { taints } });
    }, context);
  };
  const runsFree = async (
    { inputs, direct }: Started,
    work: Ready,
    call: ToolHookCall,
    api: HookApi,
    context: Context
  ): Promise<boolean> => {
    const { free } = await awaitWithContext(bound, context);
    const seat = direct && !work?.file && !mcpTool(call.name) ? work?.seat : undefined;
    if (!free || !seat || !wholly(inputs, seat) || !(await free(seat.id, call.name))) return false;
    const data = { callId: call.id, unasked: true as const };
    if (!call.parent) await gatedCall(api.conversationId, data, context);
    return true;
  };
  const gatedCall = (conversationId: ConversationId, data: GatedCall, context: Context) =>
    (harness() as Held).commit(async (tx) => {
      await tx.appendEntry(conversationId, { kind: GATED_KIND, data: { ...data } });
    }, context);
  return {
    extension: defineExtension({
      name: GUEST_GUARD,
      wraps: [guestReads(async () => (await bound).accounts), unlisted(harness)],
      hooks: [
        hook(GenerationTask, {
          async beforeRequest(_request, api, context) {
            await marked(api.conversationId, context);
            return undefined;
          },
        }),
        hook(ToolTask, {
          async beforeTool(call, api, context) {
            const found = await started(harness() as Held, api, context);
            if (!found) return undefined;
            const { taints } = found;
            await api.memo(GUEST_GATED_MEMO, true, context);
            if (!call.parent) await gatedCall(api.conversationId, { callId: call.id }, context);
            const work = await ready(taints, call, api, context);
            if (work?.why) return { block: work.why };
            if (await runsFree(found, work, call, api, context)) return undefined;
            for (const taint of work?.file ? taints.slice(0, 1) : taints) {
              const block = await review(taint, call, api, context, work?.file);
              if (block) return { block };
            }
            return undefined;
          },
        }),
      ],
    }),
    bind(host) {
      resolveHost(host);
      for (const item of host.approvals.state.value ?? [])
        if (item.kind === 'guest-tool' && item.state === 'pending' && item.detail.task)
          watch(host, item.id, item.detail.task);
    },
  };
}
