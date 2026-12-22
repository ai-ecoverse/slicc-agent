import type { Context } from '@earendil-works/chord/context';
import { awaitWithContext, BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Harness } from '@earendil-works/pi-durable';
import type { AgentsState } from '../agents.ts';
import { type GuestsAsking, guestRun, guestsAsking, seatsLive } from '../guests/asking.ts';
import type { AgentCapture } from '../guests/capture.ts';
import type { Licks } from '../licks/licks.ts';
import type { State } from '../state.ts';
import { recordedTags, type Seen, stampTags, started, starterOf } from './attributed.ts';
import type { Approvals } from './index.ts';
import { approvalPanel } from './published.ts';
import { EXPIRED } from './reasons.ts';
import {
  type Approval,
  type ApprovalRequester,
  cleanReason,
  REASONS,
  type SudoDetail,
  type SudoFile,
  type SudoReplay,
  type SudoStdin,
} from './record.ts';
import { commandOf, rootOnlyOf, shownWords, shownWordsExact } from './words.ts';

export type SudoAnswer = 'once' | 'always' | 'deny';

export type SudoDenial = { answer: 'deny'; message: string };

export type SudoTimestamp = { answer: 'once' | 'always'; timestamp: true };

export type SudoReply = SudoAnswer | SudoDenial | SudoTimestamp;

export interface SudoRequest {
  id: string;
  kind: 'sudo';
  user: string;
  uid?: number;
  target?: string;
  argv: string[];
  path?: string;
  cwd?: string;
  pid?: number;
  tag?: string;
  tags?: string[];
  tty?: string;
  createdAt?: number;
  expiresAt: number;
  always?: boolean;
  stdin?: SudoStdin;
  rootOnly?: Record<string, boolean>;
  userWritable?: SudoFile[];
  routeSha256?: string;
  chainSha256?: string;
  timestamp?: boolean;
  validate?: boolean;
}

export type SudoAsked = { id: string; error: null } | { id: null; error: string };

export interface AgentSudo extends AgentCapture {
  readonly approvals: State<Approval[]>;
  request(request: SudoRequest, where: string | null, context: Context): Promise<SudoAsked>;
  withdraw(id: string, reason: string | null, context: Context): Promise<void>;
}

const text = (value: unknown): value is string => typeof value === 'string';

export function sudoRequest(value: unknown): SudoRequest | null {
  const request = value as Partial<SudoRequest> | null;
  if (typeof request !== 'object' || request === null || request.kind !== 'sudo') return null;
  const { argv, user, expiresAt } = request;
  if (!Array.isArray(argv) || !argv.every(text)) return null;
  if (!argv.length && request.validate !== true) return null;
  if (!text(user) || typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) return null;
  return request as SudoRequest;
}

const TERMINAL = 'terminal:';
const FOLLOWER = 'follower:';

function shownWhere(where: string, given: string | undefined): string {
  if (given) return given;
  if (where.startsWith(TERMINAL)) return 'a terminal';
  if (where.startsWith(FOLLOWER)) return 'a linked device';
  return where;
}

export const unidentifiedName = (user: string): string =>
  `A program SLICC can't identify (as ${user})`;

export function sudoRequester(
  request: SudoRequest,
  agents: Readonly<AgentsState> | undefined,
  where?: string | null,
  guests?: GuestsAsking,
  seen?: Seen
): { requester: ApprovalRequester; agentId: string } {
  const starter = starterOf({ stamp: request });
  const name = request.user;
  if (!guests && !started({ stamp: request }, seen))
    return { requester: { kind: 'program', name: unidentifiedName(name) }, agentId: '' };
  if (guests && starter?.kind !== 'agent')
    return {
      requester: { kind: 'program', name: guestRun(name, guests.names), guests: guests.seats },
      agentId: '',
    };
  if (starter?.kind === 'sprinkle')
    return {
      requester: { kind: 'user', name, where: `the ${starter.id} sprinkle` },
      agentId: '',
    };
  if (starter?.kind === 'agent') {
    const { agentId } = starter;
    const id = agentId.startsWith('cone:') ? agentId.slice('cone:'.length) : agentId;
    const known = agents?.cones[id]?.name ?? agents?.scoops[id]?.name ?? name;
    const asks = guests
      ? { name: guestRun(known, guests.names), guests: guests.seats }
      : { name: known };
    return { requester: { kind: 'agent', ...asks, agentId: id }, agentId: id };
  }
  if (starter?.kind === 'user') {
    const device = starter.where.startsWith(FOLLOWER) ? starter.where.slice(FOLLOWER.length) : '';
    return {
      requester: {
        kind: 'user',
        name,
        where: shownWhere(starter.where, cleanReason(where)),
        ...(device ? { device } : {}),
      },
      agentId: '',
    };
  }
  return {
    requester:
      request.uid === 0
        ? { kind: 'user', name }
        : { kind: 'program', name: unidentifiedName(name) },
    agentId: '',
  };
}

const STDIN: readonly unknown[] = ['tty', 'none', 'pipe', 'file'];

function kernelFacts(request: SudoRequest): Partial<SudoDetail> {
  const rootOnly = rootOnlyOf(request.rootOnly);
  return {
    ...(STDIN.includes(request.stdin) ? { stdin: request.stdin } : {}),
    ...(rootOnly ? { rootOnly } : {}),
    ...(typeof request.always === 'boolean' ? { writable: request.always } : {}),
  };
}

export const validating = (request: Pick<SudoRequest, 'validate'>): boolean =>
  request.validate === true;

export const timestampFor = (user: string): string =>
  `start a sudo timestamp for ${user} (no command)`;

export function sudoDetail(request: SudoRequest): SudoDetail {
  if (validating(request))
    return { command: timestampFor(request.user), validate: true, writable: false };
  return {
    command: commandOf(request),
    ...(text(request.target) ? { target: request.target } : {}),
    ...(text(request.cwd) ? { cwd: request.cwd } : {}),
    ...(request.always === true ? { alwaysScope: 'cwd' as const } : {}),
    ...kernelFacts(request),
  };
}

const REPLAYED: Record<keyof SudoReplay, true> = {
  id: true,
  user: true,
  uid: true,
  target: true,
  argv: true,
  path: true,
  cwd: true,
  stdin: true,
  rootOnly: true,
  userWritable: true,
  routeSha256: true,
  chainSha256: true,
  tag: true,
  tags: true,
  validate: true,
};

export function sudoReplay(request: SudoRequest): SudoReplay {
  const given = (Object.keys(REPLAYED) as (keyof SudoReplay)[])
    .filter((key) => request[key] !== undefined)
    .map((key) => [key, request[key]]);
  return JSON.parse(JSON.stringify(Object.fromEntries(given)));
}

type LickDetail = Partial<Pick<SudoDetail, 'command' | 'target' | 'cwd' | 'validate'>>;

async function lickDetail(request: SudoRequest): Promise<LickDetail> {
  if (validating(request)) return { command: timestampFor(request.user), validate: true };
  const shown = await shownWords(request).catch(() => null);
  if (!shown) return {};
  return {
    command: commandOf(shown),
    ...(text(shown.target) ? { target: shown.target } : {}),
    ...(text(shown.cwd) ? { cwd: shown.cwd } : {}),
  };
}

function scoopLick(
  id: string,
  agentId: string,
  detail: LickDetail,
  agents: Readonly<AgentsState> | undefined,
  taints: GuestsAsking['taints'] = []
) {
  const scoop = agents?.scoops[agentId];
  if (!scoop) return undefined;
  const { command, target, cwd, validate } = detail;
  const as = target ? ` as ${target}` : '';
  const at = cwd ? ` in ${cwd}` : '';
  const named = command ? `to run ${command}${as}${at}` : 'to run a command with sudo';
  const asked = validate ? 'to start a sudo timestamp' : named;
  return {
    channel: 'sudo-request' as const,
    source: id,
    title: `${scoop.name} waits for sudo`,
    text: `[scoop ${scoop.name} waits for a person to approve sudo]`,
    body: `${scoop.name} asked ${asked}. A person answers it in the approvals dialog; you can't approve it. It ends when someone answers or it times out.`,
    target: `cone:${scoop.cone}` as const,
    ...(taints.length ? { taints } : {}),
  };
}

export interface SudoAttach {
  harness: Pick<Harness, 'snapshot'>;
  lineage?: (pid: number) => Promise<Seen | undefined>;
  approvals: Approvals;
  published?: State<Approval[]>;
  capture: AgentCapture;
  agents?: () => Readonly<AgentsState> | undefined;
  licks?: Pick<Licks, 'deliver'>;
}

type Waiting = { agentId: string; request: SudoRequest; taints?: GuestsAsking['taints'] };

const seenBy = async ({ lineage }: SudoAttach, pid: number | undefined) =>
  pid === undefined ? undefined : lineage?.(pid).catch(() => undefined);

function recorded(request: SudoRequest, seen: Seen | undefined): SudoRequest {
  const more = recordedTags(seen);
  return more.length
    ? { ...request, tags: [...new Set([...stampTags({ stamp: request }), ...more])] }
    : request;
}

export function createSudo(options: SudoAttach): AgentSudo & { close(): void } {
  const { approvals, harness } = options;
  const agents = () => options.agents?.();
  const waiting = new Map<string, Waiting>();
  const send = (id: string, { agentId, request, taints }: Waiting) =>
    void (async () => {
      const lick = scoopLick(id, agentId, await lickDetail(request), agents(), taints);
      if (lick) await options.licks?.deliver(lick, BACKGROUND_CONTEXT);
    })().catch(() => undefined);
  const watch = (items: readonly Approval[]) => {
    for (const [id, wait] of waiting) {
      const item = items.find((entry) => entry.id === id);
      if (item?.state === 'pending' && item.tier !== 'user') continue;
      waiting.delete(id);
      if (item?.state === 'pending') send(id, wait);
    }
  };
  const off = approvals.state.subscribe((items) => watch(items));
  const panel = options.published ? undefined : approvalPanel(approvals.state);
  return {
    approvals: options.published ?? (panel as ReturnType<typeof approvalPanel>).owner,
    capture: (request, where, context) => options.capture.capture(request, where, context),
    async request(value, where, context) {
      const given = sudoRequest(value);
      if (!given) return { id: null, error: 'This is not a sudo request.' };
      const seen = await seenBy(options, given.pid);
      const request = recorded(given, seen);
      const guests = await guestsAsking(harness, stampTags({ stamp: request }), context);
      const { requester, agentId } = sudoRequester(request, agents(), where, guests, seen);
      const signal = context.abortSignal;
      const { value: shown, exact } = await awaitWithContext(
        shownWordsExact(request, signal ? { signal } : {}),
        context
      );
      signal?.throwIfAborted();
      const detail = sudoDetail(shown);
      const item = await approvals.request(
        {
          kind: 'sudo',
          agentId,
          requester,
          tier: 'user',
          always: request.always !== false && !validating(request),
          expiresAt: request.expiresAt,
          detail,
          ...(exact ? {} : { cut: true }),
          replay: sudoReplay(request),
        },
        context
      );
      if (signal?.aborted) {
        await approvals.withdraw(item.id, REASONS.withdrawn, BACKGROUND_CONTEXT);
        signal.throwIfAborted();
      }
      if (guests && !(await seatsLive(harness, guests.seats, Date.now(), context)))
        await approvals.withdraw(item.id, REASONS.revoked, BACKGROUND_CONTEXT);
      else if (agents()?.scoops[agentId]) {
        waiting.set(item.id, { agentId, request, ...(guests ? { taints: guests.taints } : {}) });
        watch(approvals.state.value as Approval[]);
      }
      return { id: item.id, error: null };
    },
    async withdraw(id, reason, context) {
      await approvals.withdraw(id, reason, context);
    },
    close() {
      off();
      panel?.close();
      waiting.clear();
    },
  };
}

const keyOf = (request: unknown): string | null => {
  const id = (request as { id?: unknown } | null)?.id;
  return typeof id === 'string' && id ? id : null;
};

export function ownedSudo(sudo: AgentSudo): AgentSudo & { release(): void } {
  const mine = new Map<string, string | null>();
  const off = sudo.approvals.subscribe((items) => {
    if (!mine.size) return;
    const pending = new Set(
      items.filter((item) => item.state === 'pending').map((item) => item.id)
    );
    for (const id of mine.keys()) if (!pending.has(id)) mine.delete(id);
  });
  const filed = (id: string): string | undefined =>
    mine.has(id) ? id : [...mine].find(([, key]) => key === id)?.[0];
  return {
    approvals: sudo.approvals,
    capture: (request, where, context) => sudo.capture(request, where, context),
    async request(request, where, context) {
      const asked = await sudo.request(request, where, context);
      if (asked.id) {
        const row = sudo.approvals.value.find((item) => item.id === asked.id);
        if (!row || row.state === 'pending') mine.set(asked.id, keyOf(request));
      }
      return asked;
    },
    async withdraw(id, reason, context) {
      const found = filed(id);
      if (found === undefined) return;
      mine.delete(found);
      if (reason === EXPIRED) return;
      await sudo.withdraw(found, reason, context);
    },
    release() {
      off();
      for (const id of mine.keys())
        void sudo.withdraw(id, REASONS.disconnected, BACKGROUND_CONTEXT).catch(() => undefined);
      mine.clear();
    },
  };
}
