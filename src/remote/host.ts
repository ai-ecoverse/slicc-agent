import type { Context } from '@earendil-works/chord/context';
import { BACKGROUND_CONTEXT, withCancel } from '@earendil-works/chord/context';
import {
  type Conversation,
  ConversationTranscript,
  type ConversationView,
  type EntryRecord,
  type Harness,
  InboxDoc,
  LiveDoc,
  type LiveRun,
  type LiveState,
  type SubmissionId,
  type SubmissionRecord,
} from '@earendil-works/pi-durable';
import type { SendAttachment } from '../attachments.ts';
import { knownReason } from '../secrets/device-text.ts';
import { holdText, type VaultState } from '../secrets/vault.ts';
import type { Delivered, SendMode, SendRequest, SendResponse } from '../services.ts';
import type { State } from '../state.ts';
import { watchBusy } from './busy.ts';
import type { RemoteDecide, RemoteDecided } from './decide.ts';
import {
  arrange,
  clip,
  type EndReason,
  idOf,
  Mapper,
  type RemoteEvent,
  replayOf,
} from './events.ts';
import { historyFrom, historyOf, type RemoteHistory } from './history.ts';

export const VAULT_BACK = 'the vault is answering again';

export function vaultNotices(
  vault: State<VaultState> | undefined,
  push: (events: RemoteEvent[]) => void
): () => void {
  if (!vault) return () => undefined;
  let shown = vault.value ? holdText(vault.value) : undefined;
  let serial = 0;
  const notice = (text: string) => push([{ t: 'notice', id: `vault-${++serial}`, text }]);
  if (shown) notice(shown);
  return vault.subscribe((value) => {
    const next = holdText(value);
    if (next === shown) return;
    shown = next;
    notice(next ?? VAULT_BACK);
  });
}

export const MAX_QUEUED = 10000;
export const IDLE_MS = 120000;

export type RemoteOpened =
  | {
      ok: true;
      stream: string;
      delivered: Delivered | null;
      head: string | null;
      gap: boolean;
      history?: string | null;
      busy?: boolean;
    }
  | { ok: false; code: string; message: string };

const REFUSED: Record<string, string> = { busy: 'EBUSY', gone: 'ENOENT', moved: 'EAGAIN' };

async function noAgent(
  host: RemoteHost,
  agentId: string | null
): Promise<{ ok: false; code: string; message: string }> {
  return {
    ok: false,
    code: 'ENOENT',
    message: await shownText(host, `There is no agent ${agentId}.`),
  };
}

export interface RemoteBatch {
  events: RemoteEvent[];
  done: boolean;
}

export interface AgentRemote {
  prompt(
    request: {
      agentId: string | null;
      text: string;
      whenBusy: SendMode;
      thinking: boolean;
      attachments?: SendAttachment[];
    },
    context: Context
  ): Promise<RemoteOpened>;
  watch(
    request: { agentId: string | null; since: string | null; thinking: boolean; busy?: boolean },
    context: Context
  ): Promise<RemoteOpened>;
  history(
    request: { agentId: string | null; before: string | null; limit?: number; thinking: boolean },
    context: Context
  ): Promise<RemoteHistory>;
  next(stream: string, waitMs: number, context: Context): Promise<RemoteBatch>;
  close(stream: string, context: Context): Promise<void>;
  abort(agentId: string | null, context: Context): Promise<{ aborted: boolean }>;
  decide(request: RemoteDecide, context: Context): Promise<RemoteDecided>;
}

export interface RemoteHost {
  displayEntries?: (records: readonly EntryRecord[]) => Promise<EntryRecord[]>;
  displayError?: (text: string) => Promise<string>;
  harness: Harness;
  conversation(agentId: string | null, context: Context): Promise<Conversation | undefined>;
  send(request: SendRequest, conversation: number, context: Context): Promise<SendResponse>;
  vault?: State<VaultState>;
  now?: () => number;
  limit?: number;
  sweepMs?: number;
}

export class Stream<T = RemoteEvent> {
  readonly queue: T[] = [];
  done = false;
  touched: number;
  #wake: (() => void) | undefined;
  readonly #stop: () => Promise<unknown>;
  readonly #limit: number;
  readonly #overflow: readonly T[];

  constructor(stop: () => Promise<unknown>, now: number, limit: number, overflow: readonly T[]) {
    this.#stop = stop;
    this.touched = now;
    this.#limit = limit;
    this.#overflow = overflow;
  }

  push(events: readonly T[]): void {
    if (this.done || !events.length) return;
    this.queue.push(...events);
    if (this.queue.length > this.#limit) {
      this.queue.length = 0;
      this.queue.push(...this.#overflow);
      void this.finish();
    }
    this.#wake?.();
  }

  async finish(): Promise<void> {
    if (this.done) return;
    this.done = true;
    this.#wake?.();
    await this.#stop().catch(() => undefined);
  }

  wait(ms: number, signal?: AbortSignal): Promise<void> {
    if (this.queue.length || this.done) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      signal?.addEventListener('abort', done, { once: true });
      function done() {
        clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      }
      this.#wake = () => {
        this.#wake = undefined;
        done();
      };
    });
  }
}

function deliveredOf(
  status: { status: string } | undefined,
  whenBusy: SendMode,
  busy: boolean
): Delivered {
  if (status?.status === 'queued') return whenBusy === 'followUp' ? 'follow-up' : 'steer';
  return busy ? 'steer' : 'run';
}

function headOf(events: readonly RemoteEvent[]): string | null {
  for (let at = events.length - 1; at >= 0; at--) {
    const id = idOf(events[at] as RemoteEvent);
    if (id) return id;
  }
  return null;
}

const LIVE = LiveDoc.definition.kind;
const INBOX = InboxDoc.definition.kind;
const PAGES = 40;

function liveOf(view: ConversationView): LiveState | undefined {
  return view.docs[LIVE] as LiveState | undefined;
}

function inboxOf(view: ConversationView): readonly { mode?: string }[] {
  const inbox = view.docs[INBOX] as { items?: readonly { mode?: string }[] } | undefined;
  return inbox?.items ?? [];
}

function entryId(record: SubmissionRecord | undefined): number | undefined {
  if (record && 'entry' in record && typeof record.entry === 'number') return record.entry;
  return undefined;
}

function abandoned(record: SubmissionRecord | undefined): boolean {
  return record !== undefined && record.status !== 'queued' && record.status !== 'placed';
}

function settled(record: SubmissionRecord | undefined, user: number | undefined): boolean {
  if (!record || user === undefined) return false;
  return record.status === 'done' || record.status === 'unanswered';
}

function endReason(record: SubmissionRecord | undefined, mapper: Mapper): EndReason {
  if (record?.status === 'unanswered') return record.reason === 'aborted' ? 'aborted' : 'error';
  return mapper.reason;
}

function endMessage(
  record: SubmissionRecord | undefined,
  mapper: Mapper,
  reason: EndReason
): string | undefined {
  if (reason !== 'error') return undefined;
  if (mapper.error) return mapper.error;
  if (record?.status !== 'unanswered') return 'error';
  const detail = record.detail;
  return clip(typeof detail === 'string' && detail ? detail : record.reason, 1000);
}

async function submissionOf(
  harness: Harness,
  id: SubmissionId,
  context: Context
): Promise<SubmissionRecord | undefined> {
  const submission = await harness.submission(id, context);
  return submission?.status(context);
}

function shownText(host: RemoteHost, text: string): Promise<string> {
  return host.displayError ? host.displayError(text) : Promise.resolve(text);
}

async function shownRecord(
  host: RemoteHost,
  record: SubmissionRecord | undefined
): Promise<SubmissionRecord | undefined> {
  if (record?.status !== 'unanswered' || !host.displayError) return record;
  const { detail, ...rest } = record;
  const reason = knownReason(record.reason) ? record.reason : await shownText(host, record.reason);
  const said = typeof detail === 'string' && detail ? await shownText(host, detail) : undefined;
  return { ...rest, reason, ...(said === undefined ? {} : { detail: said }) } as SubmissionRecord;
}

async function shownEntries(
  host: RemoteHost,
  mapper: Mapper,
  entries: readonly EntryRecord[]
): Promise<EntryRecord[]> {
  const fresh = entries.filter((entry) => !mapper.seen(Number(entry.id)));
  return host.displayEntries ? host.displayEntries(fresh) : fresh;
}

async function shownLive(
  host: RemoteHost,
  mapper: Mapper,
  live: LiveState | undefined
): Promise<LiveState | undefined> {
  if (!live || !host.displayError) return live;
  const wants = mapper.wants(live);
  const { generation, runFailure } = live;
  const retry = generation?.retry;
  const error = retry && (wants.retry ? await shownText(host, retry.error) : '');
  const detail = runFailure?.detail;
  const said = detail && wants.failure ? await shownText(host, detail) : undefined;
  return {
    ...live,
    ...(generation && retry ? { generation: { ...generation, retry: { ...retry, error } } } : {}),
    ...(runFailure
      ? {
          runFailure: {
            ...runFailure,
            detail: said,
          },
        }
      : {}),
  } as LiveState;
}

async function caughtUp(
  transcript: ConversationTranscript,
  view: ConversationView,
  context: Context
): Promise<EntryRecord[]> {
  let merged = transcript.merge(view);
  for (let page = 0; page < PAGES; page++) {
    const gap = merged.items.find((item) => item.kind === 'gap');
    if (gap?.kind !== 'gap') break;
    merged = await transcript.fillGap(gap, context);
  }
  return merged.items.flatMap((item) => (item.kind === 'entry' ? [item.entry] : []));
}

async function recall(
  transcript: ConversationTranscript,
  view: ConversationView,
  since: string | null,
  thinking: boolean,
  context: Context
): Promise<Recalled> {
  let merged = transcript.merge(view);
  const partial = liveOf(view)?.generation?.message as never;
  const pack = () => {
    const entries = merged.items.flatMap((item) => (item.kind === 'entry' ? [item.entry] : []));
    return { entries, ...replayOf(entries, partial, thinking) };
  };
  let packed = pack();
  const has = () => since !== null && packed.events.some((event) => idOf(event) === since);
  for (let page = 0; page < PAGES && since !== null && !has(); page++) {
    const gap = merged.items.find((item) => item.kind === 'gap');
    if (gap?.kind === 'gap') merged = await transcript.fillGap(gap, context);
    else if (merged.items[0]?.kind === 'earlier') merged = await transcript.loadEarlier(context);
    else break;
    packed = pack();
  }
  return { ...packed, message: partial, gap: since !== null && !has() };
}

async function shownView(
  host: RemoteHost,
  transcript: ConversationTranscript,
  mapper: Mapper,
  view: ConversationView,
  frame: Context
): Promise<{ entries: EntryRecord[]; live: LiveState | undefined }> {
  const entries = await caughtUp(transcript, view, frame);
  const live = await shownLive(host, mapper, liveOf(view));
  return { entries: await shownEntries(host, mapper, entries), live };
}

function replayer(
  host: RemoteHost,
  recalled: Recalled,
  request: { since: string | null; thinking: boolean },
  done: () => void
) {
  const found = request.since !== null && recalled.events.some((e) => idOf(e) === request.since);
  return async (stream: Stream) => {
    if (found) stream.push(await replaySince(host, recalled, request));
    else if (request.since === null) stream.push(recalled.partial);
    done();
  };
}

type Recalled = {
  entries: EntryRecord[];
  events: RemoteEvent[];
  partial: RemoteEvent[];
  message: Parameters<Mapper['partial']>[0];
  gap: boolean;
};

function anchorOf(entries: readonly EntryRecord[], since: string | null, thinking: boolean) {
  const probe = new Mapper(thinking);
  for (const [index, entry] of entries.entries()) {
    const events = probe.entry(entry);
    const at = events.findIndex((event) => idOf(event) === since);
    if (at < 0) continue;
    const after = events.slice(at).some((event) => idOf(event) !== since);
    return { start: after ? index : index + 1, own: events[at] as RemoteEvent, after };
  }
  return { start: entries.length, own: undefined, after: true };
}

const repeated = (own: RemoteEvent | undefined): RemoteEvent[] =>
  own && (own.t === 'text' || own.t === 'thinking') ? [own] : [];

async function replaySince(
  host: RemoteHost,
  recalled: Recalled,
  request: { since: string | null; thinking: boolean }
): Promise<RemoteEvent[]> {
  const { entries, message } = recalled;
  const anchor = anchorOf(entries, request.since, request.thinking);
  const mapper = new Mapper(request.thinking);
  for (const entry of entries.slice(0, anchor.start)) mapper.entry(entry);
  const tail = entries.slice(anchor.start);
  const shown = host.displayEntries ? await host.displayEntries(tail) : tail;
  const events = [...shown.flatMap((entry) => mapper.entry(entry)), ...mapper.partial(message)];
  if (!anchor.after) return [...repeated(anchor.own), ...events];
  const rest = events.slice(events.findIndex((event) => idOf(event) === request.since));
  const next = rest.findIndex((event) => idOf(event) !== request.since);
  return [...repeated(rest[0]), ...(next < 0 ? [] : rest.slice(next))];
}

function sealFolded(
  events: RemoteEvent[],
  announced: boolean,
  submission: number,
  record: SubmissionRecord | undefined,
  mapper: Mapper
): { reason: EndReason; message: string | undefined } {
  const reason = endReason(record, mapper);
  const message = endMessage(record, mapper, reason);
  if (!announced && !events.some((event) => event.t === 'run' && event.state === 'start')) {
    const at = events.findIndex((event) => event.t !== 'user');
    const start: RemoteEvent = { t: 'run', state: 'start' };
    if (at < 0) events.push(start);
    else events.splice(at, 0, start);
  }
  if (reason === 'error' && message && !events.some((event) => event.t === 'error'))
    events.push({ t: 'error', id: `run-${submission}`, message });
  events.push({ t: 'run', state: 'end', reason });
  return { reason, message };
}

export class Follower {
  readonly #mapper: Mapper;
  readonly #submission: number;
  readonly #delivered: Delivered;
  readonly #out: RemoteEvent[] = [];
  #user: number | undefined;
  #started = false;
  #announced = false;
  #oursFirst: string | undefined;

  constructor(mapper: Mapper, submission: SubmissionId, delivered: Delivered) {
    this.#mapper = mapper;
    this.#submission = Number(submission);
    this.#delivered = delivered;
  }

  drain(): RemoteEvent[] {
    return this.#out.splice(0);
  }

  #end(reason: EndReason, message?: string): true {
    this.#out.push({ t: 'end', reason, ...(message ? { message } : {}) });
    return true;
  }

  #claim(run: LiveRun | undefined): void {
    if (!run || this.#user === undefined) return;
    const task = String(run.taskId);
    const first = run.first === undefined ? undefined : String(run.first);
    const key = first ?? `task:${task}`;
    if (this.#oursFirst === `task:${task}`) {
      this.#oursFirst = key;
      return;
    }
    if (this.#oursFirst !== undefined) return;
    const owns = run.inputs.some((id) => Number(id) === this.#submission);
    if (owns || first === String(this.#user)) this.#oursFirst = key;
  }

  take(
    entries: readonly EntryRecord[],
    live: LiveState | undefined,
    record: SubmissionRecord | undefined
  ): boolean {
    const placed = entryId(record);
    if (placed !== undefined) this.#user = placed;
    if (this.#user === undefined && abandoned(record)) return this.#end('aborted');
    if (this.#user !== undefined) this.#mapper.deliverAs(this.#user, this.#delivered);
    this.#claim(live?.run);
    const mapped = this.#mapper.apply(entries, live);
    const done = settled(record, this.#user);
    const endedOurs = this.#oursFirst !== undefined && this.#mapper.endedFirst === this.#oursFirst;
    let events = arrange(
      mapped.entryEvents,
      mapped.liveEvents,
      this.#user === undefined ? undefined : String(this.#user)
    );
    if (!(endedOurs || done))
      events = events.filter((event) => event.t !== 'run' || event.state !== 'end');
    if (!this.#started) {
      if (this.#user === undefined || !entries.some((entry) => entry.id === this.#user))
        return false;
      this.#started = true;
    }
    if (events.some((event) => event.t === 'run' && event.state === 'start'))
      this.#announced = true;
    const hasEnd = events.some((event) => event.t === 'run' && event.state === 'end');
    if (this.#started && done && live?.run === undefined && !hasEnd) {
      const sealed = sealFolded(events, this.#announced, this.#submission, record, this.#mapper);
      this.#out.push(...events);
      return this.#end(sealed.reason, sealed.message);
    }
    this.#out.push(...events);
    if (hasEnd && (endedOurs || (done && live?.run === undefined)))
      return this.#end(this.#mapper.endedReason, this.#mapper.endedError);
    return false;
  }
}

type OnView = (view: ConversationView, context: Context) => Promise<void>;

type Opened = { id: string; stream: Stream; idle(): boolean };

type Watched = {
  conversation: Conversation;
  view: ConversationView;
  transcript: ConversationTranscript;
  open(
    onView: OnView,
    options?: {
      ended?: () => void;
      first?: (stream: Stream) => Promise<void>;
      drained?: () => void;
    }
  ): Opened;
  stop(): Promise<void>;
};

function marksOf(view: ConversationView): string {
  const live = liveOf(view);
  const run = live?.run;
  return JSON.stringify([
    run ? [run.taskId, run.first ?? null, run.inputs] : null,
    live?.generation?.retry?.at ?? null,
    (live?.compactions ?? []).map((item) => item.taskId),
    (live?.tools ?? []).map((slot) => [slot.callId, slot.status, slot.entry ?? null]),
    live?.runFailure?.taskId ?? null,
  ]);
}

async function attachWatch(
  host: RemoteHost,
  agentId: string | null,
  context: Context,
  now: number,
  track: (stream: Stream) => string
): Promise<Watched | undefined> {
  const conversation = await host.conversation(agentId, context);
  if (!conversation) return undefined;
  const cancel = withCancel(BACKGROUND_CONTEXT);
  let watch: Awaited<ReturnType<Conversation['watch']>>;
  try {
    watch = await conversation.watch(cancel.context);
  } catch (error) {
    cancel.cancel();
    throw error;
  }
  const view = watch.value;
  const transcript = new ConversationTranscript((query, limit, ctx) =>
    conversation.entries(query, limit, undefined, ctx)
  );
  const open: Watched['open'] = (onView, options = {}) => {
    let off = () => undefined as void;
    const stream = new Stream<RemoteEvent>(
      async () => {
        off();
        options.ended?.();
        await watch.stop();
        cancel.cancel();
      },
      now,
      host.limit ?? MAX_QUEUED,
      [{ t: 'end', reason: 'error', message: 'the stream fell too far behind' }]
    );
    const id = track(stream);
    off = vaultNotices(host.vault, (notices) => stream.push(notices));
    const fail = async (error: unknown) => {
      const message = error instanceof Error ? error.message : 'the stream failed';
      stream.push([
        { t: 'end', reason: 'error', message: clip(await shownText(host, message), 1000) },
      ]);
      await stream.finish();
    };
    const queue: { view: ConversationView; frame: Context; marks: string }[] = [];
    let ready = !options.first;
    let draining = false;
    const drain = async () => {
      if (draining || !ready) return;
      draining = true;
      try {
        for (let next = queue.shift(); next && !stream.done; next = queue.shift())
          await onView(next.view, next.frame);
      } catch (error) {
        await fail(error);
      } finally {
        draining = false;
        options.drained?.();
      }
    };
    watch.start(async (call, frame) => {
      if (call.kind !== 'value') return;
      const marks = marksOf(call.value);
      const item = { view: call.value, frame, marks };
      if (queue.at(-1)?.marks === marks) queue[queue.length - 1] = item;
      else queue.push(item);
      void drain();
    });
    if (options.first)
      void options.first(stream).then(() => {
        ready = true;
        return drain();
      }, fail);
    return { id, stream, idle: () => !draining && queue.length === 0 };
  };
  return {
    conversation,
    view,
    transcript,
    open,
    stop: async () => {
      await watch.stop();
      cancel.cancel();
    },
  };
}

export function createRemote(
  host: RemoteHost
): Omit<AgentRemote, 'decide'> & { dispose(): Promise<void> } {
  const now = host.now ?? Date.now;
  const streams = new Map<string, Stream>();
  let serial = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  const sweep = () => {
    for (const [id, stream] of streams)
      if (now() - stream.touched > IDLE_MS) {
        streams.delete(id);
        void stream.finish();
      }
    if (!streams.size && timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
  const track = (stream: Stream) => {
    const id = `s${++serial}-${crypto.randomUUID()}`;
    streams.set(id, stream);
    timer ??= setInterval(sweep, host.sweepMs ?? IDLE_MS / 4);
    return id;
  };
  const watching = (agentId: string | null, context: Context) =>
    attachWatch(host, agentId, context, now(), track);
  return {
    async prompt(request, context) {
      sweep();
      const watched = await watching(request.agentId, context);
      if (!watched) return noAgent(host, request.agentId);
      const live = liveOf(watched.view);
      const busy = Boolean(live?.run);
      const response = await host.send(
        {
          text: request.text,
          whenBusy: request.whenBusy,
          requestId: null,
          ...(request.attachments?.length ? { attachments: request.attachments } : {}),
          ...(request.agentId === null ? {} : { agentId: request.agentId }),
        },
        watched.conversation.id,
        context
      );
      if (!response.accepted) {
        await watched.stop();
        return {
          ok: false,
          code: REFUSED[response.error.code] ?? 'EIO',
          message: await shownText(host, response.error.message),
        };
      }
      const submission = Number(response.submissionId) as SubmissionId;
      const record = await submissionOf(host.harness, submission, context);
      const delivered = deliveredOf(record, request.whenBusy, busy);
      const mapper = new Mapper(request.thinking);
      watched.transcript.merge(watched.view);
      for (const entry of watched.view.entries) mapper.entry(entry);
      mapper.see(live);
      mapper.error = undefined;
      mapper.holdUsers = true;
      const follower = new Follower(mapper, submission, delivered);
      const { id, stream } = watched.open(async (view, frame) => {
        const status = await shownRecord(host, await submissionOf(host.harness, submission, frame));
        const shown = await shownView(host, watched.transcript, mapper, view, frame);
        const ended = follower.take(shown.entries, shown.live, status);
        stream.push(follower.drain());
        if (ended) await stream.finish();
      });
      return { ok: true, stream: id, delivered, head: null, gap: false };
    },
    async watch(request, context) {
      sweep();
      const watched = await watching(request.agentId, context);
      if (!watched) return noAgent(host, request.agentId);
      const recalled = await recall(
        watched.transcript,
        watched.view,
        request.since,
        request.thinking,
        context
      );
      const head = headOf(recalled.events);
      const mapper = new Mapper(request.thinking);
      for (const entry of recalled.entries) mapper.entry(entry);
      mapper.see(liveOf(watched.view));
      let sink: Stream<RemoteEvent> | undefined;
      let replayed = false;
      let idle = () => true;
      const ready = (busy: boolean) => replayed && (busy || (!mapper.running && idle()));
      const busy = request.busy
        ? await watchBusy(
            host.harness,
            {
              conversation: watched.conversation,
              snapshot: { run: liveOf(watched.view)?.run, inbox: inboxOf(watched.view) },
              stop: () => watched.stop(),
            },
            (events) => sink?.push(events),
            context,
            ready
          ).catch(async (error) => {
            await watched.stop();
            throw error;
          })
        : undefined;
      const replay = replayer(host, recalled, request, () => {
        replayed = true;
        busy?.gate.changed();
      });
      const opened = watched.open(
        async (view, frame) => {
          const shown = await shownView(host, watched.transcript, mapper, view, frame);
          const mapped = mapper.apply(shown.entries, shown.live);
          const events = arrange(mapped.entryEvents, mapped.liveEvents);
          opened.stream.push(busy ? busy.gate.before(events) : events);
        },
        { ended: busy?.stop, first: replay, drained: () => busy?.gate.changed() }
      );
      const { id, stream } = opened;
      idle = opened.idle;
      sink = stream;
      return {
        ok: true,
        stream: id,
        delivered: null,
        head,
        gap: recalled.gap,
        history: historyFrom(recalled.entries, watched.view.before),
        ...(busy ? { busy: busy.opened } : {}),
      };
    },
    async history(request, context) {
      const conversation = await host.conversation(request.agentId, context);
      if (!conversation) return noAgent(host, request.agentId);
      return historyOf(conversation, request, context, host.displayEntries);
    },
    async next(id, waitMs, context) {
      const stream = streams.get(id);
      if (!stream) return { events: [], done: true };
      stream.touched = now();
      await stream.wait(Math.max(0, Math.min(waitMs, 30000)));
      context.abortSignal?.throwIfAborted();
      const events = stream.queue.splice(0);
      const done = stream.done && stream.queue.length === 0;
      if (done) streams.delete(id);
      return { events, done };
    },
    async close(id) {
      const stream = streams.get(id);
      streams.delete(id);
      await stream?.finish();
    },
    async abort(agentId, context) {
      const conversation = await host.conversation(agentId, context);
      if (!conversation) {
        const { code, message } = await noAgent(host, agentId);
        throw Object.assign(new Error(message), { code });
      }
      const watched = await conversation.watch(context);
      const busy = Boolean(liveOf(watched.value)?.run);
      try {
        if (busy) await conversation.abort(context);
      } finally {
        await watched.stop();
      }
      return { aborted: busy };
    },
    async dispose() {
      clearInterval(timer);
      timer = undefined;
      const all = [...streams.values()];
      streams.clear();
      await Promise.all(all.map((stream) => stream.finish()));
    },
  };
}
