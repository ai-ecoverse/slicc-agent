import { awaitWithContext, type Context } from '@earendil-works/chord/context';
import {
  type CommitPublication,
  type ConversationId,
  type Harness,
  InboxDoc,
  type InboxState,
  LiveDoc,
  type LiveState,
} from '@earendil-works/pi-durable';
import { AgentsDoc, type AgentsState, live } from '../agents.ts';
import { LicksOutbox } from '../licks/licks.ts';
import { coneOf, ScoopWorkDoc } from '../scoops/service.ts';
import type { RemoteEvent } from './events.ts';

export interface BusyState {
  busy: boolean;
  why: string[];
}

export type Work = {
  feeds: Record<string, { scoop: string }>;
  waits: Record<string, { cone: string }>;
};

export type Outbox = {
  queues: Record<string, { pending: { lick: { channel: string } } | null }>;
};

const KINDS = {
  live: LiveDoc.definition.kind,
  inbox: InboxDoc.definition.kind,
  agents: AgentsDoc.definition.kind,
  work: ScoopWorkDoc.definition.kind,
  outbox: LicksOutbox.definition.kind,
};

function running(value: unknown): boolean {
  return Boolean((value as LiveState | null)?.run);
}

function waiting(value: unknown): boolean {
  return ((value as InboxState | null)?.items ?? []).some((item) => item.mode !== 'write');
}

function mark(set: Set<number>, id: number, on: boolean): void {
  if (on) set.add(id);
  else set.delete(id);
}

export function landsOn(
  state: Readonly<AgentsState> | undefined,
  key: string,
  channel: string
): number | undefined {
  if (!state) return undefined;
  const target = key.split('|')[0] as string;
  const active = state.cones[state.active]?.conversation;
  if (target === 'cone') return active;
  if (target.startsWith('cone:'))
    return state.cones[target.slice('cone:'.length)]?.conversation ?? active;
  if (channel === 'webhook') return active;
  const scoop = state.scoops[target];
  return scoop && live(scoop) ? scoop.conversation : active;
}

type BusySnapshot = {
  run?: unknown;
  inbox: readonly { mode?: string }[];
};

export function snapshotBusy(snapshot: BusySnapshot): boolean {
  return Boolean(snapshot.run) || snapshot.inbox.some((item) => item.mode !== 'write');
}

export class BusyTracker {
  readonly #conversation: number;
  #home: number;
  readonly #running = new Set<number>();
  readonly #waiting = new Set<number>();
  #agents: Readonly<AgentsState> | undefined;
  #work: Readonly<Work> | undefined;
  #outbox: Readonly<Outbox> | undefined;
  #cone: string | undefined;

  constructor(conversation: number) {
    this.#conversation = conversation;
    this.#home = conversation;
  }

  seed(agents: unknown, work: unknown, outbox: unknown): void {
    this.#agents = agents as AgentsState | undefined;
    this.#work = work as Work | undefined;
    this.#outbox = outbox as Outbox | undefined;
    const state = this.#agents;
    if (!state) return;
    const own = Object.values(state.scoops).find(
      (record) => record.conversation === this.#conversation
    );
    this.#cone = coneOf(state, this.#conversation) ?? own?.cone;
    this.#home = own
      ? (state.cones[own.cone]?.conversation ?? this.#conversation)
      : this.#conversation;
  }

  conversations(): number[] {
    const scoops = this.#scoops().map(([, record]) => record.conversation);
    return [...new Set([this.#home, this.#conversation, ...scoops])];
  }

  conversation(id: number, live: unknown, inbox: unknown): void {
    mark(this.#running, id, running(live));
    mark(this.#waiting, id, waiting(inbox));
  }

  apply(publication: CommitPublication): boolean {
    let touched = false;
    for (const change of publication.changes) {
      if (change.type !== 'document' || change.record.key !== undefined) continue;
      if (change.kind !== 'change' && change.kind !== 'retire') continue;
      const { kind } = change.record;
      const id = change.conversationId;
      const value = change.kind === 'change' ? change.value : undefined;
      if (kind === KINDS.live && id !== undefined) mark(this.#running, id, running(value));
      else if (kind === KINDS.inbox && id !== undefined) mark(this.#waiting, id, waiting(value));
      else if (kind === KINDS.agents && id === undefined)
        this.#agents = value as AgentsState | undefined;
      else if (kind === KINDS.work && id === undefined) this.#work = value as Work | undefined;
      else if (kind === KINDS.outbox && id === undefined)
        this.#outbox = value as Outbox | undefined;
      else continue;
      touched = true;
    }
    return touched;
  }

  #scoops() {
    const cone = this.#cone;
    if (cone === undefined) return [];
    return Object.entries(this.#agents?.scoops ?? {}).filter(
      ([, record]) => record.cone === cone && live(record)
    );
  }

  #busy(id: number): boolean {
    return this.#running.has(id) || this.#waiting.has(id);
  }

  #pending(ours: Set<number>): boolean {
    const cone = this.#cone;
    if (cone !== undefined && Object.values(this.#work?.waits ?? {}).some((w) => w.cone === cone))
      return true;
    return Object.entries(this.#outbox?.queues ?? {}).some(([key, queue]) => {
      if (!queue.pending) return false;
      const lands = landsOn(this.#agents, key, queue.pending.lick.channel);
      return lands !== undefined && ours.has(lands);
    });
  }

  value(): BusyState {
    const why: string[] = [];
    if (this.#busy(this.#home)) why.push('cone');
    const scoops = this.#scoops();
    const feeds = Object.values(this.#work?.feeds ?? {});
    for (const [id, record] of scoops)
      if (this.#busy(record.conversation) || feeds.some((feed) => feed.scoop === id))
        why.push(`scoop:${record.name}`);
    const ours = new Set([this.#home, ...scoops.map(([, record]) => record.conversation)]);
    if (this.#pending(ours)) why.push('pending-lick');
    return { busy: why.length > 0, why };
  }
}

export function raced<T>(work: Promise<T>, context: Context): Promise<T> {
  work.catch(() => undefined);
  return awaitWithContext(work, context);
}

export async function trackBusy(
  harness: Harness,
  conversation: number,
  context: Context
): Promise<{ tracker: BusyTracker; listen(listener: () => void): void; stop(): void }> {
  const tracker = new BusyTracker(conversation);
  const buffer: CommitPublication[] = [];
  let ready = false;
  let listener: () => void = () => undefined;
  context.abortSignal?.throwIfAborted();
  const commits = harness.observeCommits({
    advance(publication) {
      if (!ready) buffer.push(publication);
      else if (tracker.apply(publication)) listener();
    },
    end() {},
  });
  const stop = () => commits.detach();
  const signal = context.abortSignal;
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const [agents, work, outbox] = await raced(
      Promise.all([
        harness.snapshot(AgentsDoc, context),
        harness.snapshot(ScoopWorkDoc, context),
        harness.snapshot(LicksOutbox, context),
      ]),
      context
    );
    tracker.seed(agents, work, outbox);
    signal?.throwIfAborted();
    await raced(
      Promise.all(
        tracker.conversations().map(async (id) => {
          const [liveDoc, inboxDoc] = await Promise.all([
            harness.snapshot(LiveDoc, id as ConversationId, context),
            harness.snapshot(InboxDoc, id as ConversationId, context),
          ]);
          tracker.conversation(id, liveDoc, inboxDoc);
        })
      ),
      context
    );
  } catch (error) {
    stop();
    throw error;
  } finally {
    signal?.removeEventListener('abort', stop);
  }
  for (const publication of buffer.splice(0)) tracker.apply(publication);
  ready = true;
  return {
    tracker,
    listen(next) {
      listener = next;
    },
    stop,
  };
}

export function busyLine(state: BusyState): RemoteEvent {
  return state.busy ? { t: 'busy', busy: true, why: state.why } : { t: 'busy', busy: false };
}

export class BusyGate {
  readonly #tracker: BusyTracker;
  readonly #push: (events: RemoteEvent[]) => void;
  #sent: boolean;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #held = false;

  constructor(tracker: BusyTracker, push: (events: RemoteEvent[]) => void, sent: boolean) {
    this.#tracker = tracker;
    this.#push = push;
    this.#sent = sent;
  }

  before(events: RemoteEvent[]): RemoteEvent[] {
    if (this.#sent || !events.some((event) => event.t === 'run' && event.state === 'start'))
      return events;
    this.#sent = true;
    const now = this.#tracker.value();
    this.changed();
    return [busyLine(now.busy ? now : { busy: true, why: ['cone'] }), ...events];
  }

  changed(): void {
    const busy = this.#tracker.value().busy;
    if (this.#timer !== undefined || busy === this.#sent || (this.#held && !busy)) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      const now = this.#tracker.value();
      if (now.busy === this.#sent || (this.#held && !now.busy)) return;
      this.#sent = now.busy;
      this.#push([busyLine(now)]);
    }, 0);
  }

  hold(): void {
    this.#held = true;
  }

  release(): void {
    this.#held = false;
    this.changed();
  }

  stop(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
  }
}

export async function watchBusy(
  harness: Harness,
  watched: { conversation: { id: number }; snapshot: BusySnapshot; stop(): Promise<unknown> },
  push: (events: RemoteEvent[]) => void,
  context: Context
): Promise<{ opened: boolean; gate: BusyGate; stop(): void }> {
  const busy = await trackBusy(harness, watched.conversation.id, context).catch(async (error) => {
    await watched.stop();
    throw error;
  });
  const opened = busy.tracker.value().busy || snapshotBusy(watched.snapshot);
  const gate = new BusyGate(busy.tracker, push, opened);
  busy.listen(() => gate.changed());
  gate.changed();
  return {
    opened,
    gate,
    stop() {
      busy.stop();
      gate.stop();
    },
  };
}
