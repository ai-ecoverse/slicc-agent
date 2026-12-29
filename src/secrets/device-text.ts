import type { ConversationView, EntryRecord } from '@earendil-works/pi-durable';
import { JUDGE_KIND } from '../approvals/aligned.ts';
import { ASKED_KIND, GUEST_INPUT_KIND } from '../guests/attribution.ts';
import { framing, rendered } from '../harness-text.ts';
import type { Ran } from '../kernel/trace.ts';
import { formatLick, type Lick, parseLick } from '../licks/lick.ts';
import { RAN_KEY, ranOf } from '../ran/shown.ts';
import type { Floor } from './projection.ts';
import { scrubbing, scrubHold, scrubValues } from './scrub.ts';
import { WAITING } from './vault.ts';

export const UNSCRUBBED = 'The error text could not be scrubbed.';
export const HELD_ERROR = 'The error text is waiting for the vault.';
const LOOSE_MAX = 1000;
const IN_FLIGHT_MAX = 64;

export type Shown = { text: string; epoch?: number };

const REASONS = new Set([
  'aborted',
  'faulted',
  'interrupted',
  'migration_failed',
  'missing_task',
  'model_error',
  'no_model',
  'nothing_to_answer',
  'orphaned',
  'reset',
  'restart_limit',
  'run_failed',
  'stale',
  'task_too_old',
  'turn_limit',
]);

export const knownReason = (reason: string): boolean => REASONS.has(reason);

function scrubbed(text: string, signal: AbortSignal): Promise<string> {
  return scrubHold()
    .ready(signal)
    .then(() => scrubValues(text, { signal }));
}

type Json = Record<string, unknown>;
type Message = { content?: unknown; stopReason?: unknown; isError?: unknown };
type Item = { content?: unknown; entry?: EntryRecord };
type ReadText = (text: string, lick?: Lick, failed?: string) => string;
type Reader = (owner: object) => ReadText;

function said<T>(item: T, key: string, read: Reader, owner: unknown = item): T {
  const text = (item as Json | undefined)?.[key];
  if (typeof text !== 'string' || !text) return item;
  const shown = read(owner as object)(text, undefined, UNSCRUBBED);
  return shown === text ? item : { ...item, [key]: shown };
}

function without<T>(item: T, key: string): T {
  if (!item || typeof item !== 'object' || !(key in item)) return item;
  const { [key]: _, ...rest } = item as Json;
  return rest as T;
}

const within = <T>(item: T, key: string, next: unknown): T =>
  (item as Json)[key] === next ? item : { ...item, [key]: next };

function each<T>(rows: readonly T[] | undefined, shown: (row: T) => T): readonly T[] | undefined {
  const next = rows?.map(shown);
  return next?.every((row, i) => row === rows?.[i]) ? rows : next;
}

function answer<T>(message: T, read: Reader): T {
  return said(without(message, 'diagnostics'), 'errorMessage', read, message);
}

type Slot = { diagnostics?: Json[]; summary?: Json };

function note(item: Json, read: Reader): Json {
  const { severity, message } = said(item, 'message', read);
  return { severity, message };
}

function slot<T extends Slot>(row: T, read: Reader): T {
  const diagnostics = row.diagnostics?.map((item) => note(item, read));
  const next = within(row, 'diagnostics', diagnostics);
  return within(next, 'summary', without(row.summary, 'error'));
}

type Live = {
  generation?: { message?: object; retry?: object };
  runFailure?: object;
  compactionFailure?: object;
  compactions?: { retry?: object }[];
  tools?: Slot[];
  nestedTools?: Slot[];
};

function live(doc: Live, read: Reader): Live {
  const { generation } = doc;
  let next = within(doc, 'runFailure', said(doc.runFailure, 'detail', read));
  next = within(next, 'compactionFailure', said(doc.compactionFailure, 'error', read));
  if (generation) {
    const waited = within(generation, 'retry', said(generation.retry, 'error', read));
    next = within(next, 'generation', within(waited, 'message', answer(waited.message, read)));
  }
  const retried = (row: { retry?: object }) => within(row, 'retry', said(row.retry, 'error', read));
  next = within(next, 'compactions', each(doc.compactions, retried));
  next = within(
    next,
    'tools',
    each(doc.tools, (row) => slot(row, read))
  );
  return within(
    next,
    'nestedTools',
    each(doc.nestedTools, (row) => slot(row, read))
  );
}

function content(value: unknown, marker: boolean, read: ReadText, failed?: string): unknown {
  const text = (value: string) => {
    if (marker) return read(value, undefined, failed);
    if (!value.startsWith('<lick ') || !value.includes('channel="sudo-run"')) return value;
    const lick = parseLick(value);
    return lick?.channel === 'sudo-run' ? read(value, lick) : value;
  };
  if (typeof value === 'string') return text(value);
  if (!Array.isArray(value)) return value;
  let changed = false;
  const parts = value.map((part) => {
    if (part?.type !== 'text' || typeof part.text !== 'string') return part;
    const shown = text(part.text);
    if (shown === part.text) return part;
    changed = true;
    return { ...part, text: shown };
  });
  return changed ? parts : value;
}

type Part = { type: string; text?: string };
type Show = (text: string) => string;
type Result = Message & { details?: unknown };

const projected = new WeakMap<EntryRecord, { key: string; entry: EntryRecord }>();

function shownRan(ran: Ran, show: Show): Ran {
  const { exit } = ran;
  return {
    programs: ran.programs.map(({ name, status, signal, quiet }) => ({
      name: show(name),
      ...(typeof status === 'number' ? { status } : {}),
      ...(typeof signal === 'string' ? { signal: show(signal) } : {}),
      ...(quiet === true ? { quiet } : {}),
    })),
    ms: ran.ms,
    ...(typeof ran.more === 'number' ? { more: ran.more } : {}),
    ...(typeof ran.dropped === 'number' ? { dropped: ran.dropped } : {}),
    ...(exit
      ? {
          exit: {
            status: exit.status,
            ...(typeof exit.signal === 'string' ? { signal: show(exit.signal) } : {}),
          },
        }
      : {}),
    ...(typeof ran.intent === 'string' ? { intent: show(ran.intent) } : {}),
  };
}

function shownDetails(details: unknown, show: Show): Json | undefined {
  const ran = ranOf(details);
  const { patch, path } = (details ?? {}) as Json;
  const shown = {
    ...(ran ? { [RAN_KEY]: shownRan(ran, show) } : {}),
    ...(typeof patch === 'string' ? { patch: show(patch) } : {}),
    ...(typeof path === 'string' ? { path: show(path) } : {}),
  };
  return Object.keys(shown).length ? shown : undefined;
}

function failedResult(raw: EntryRecord, read: Reader): EntryRecord {
  const [message, ...more] = (raw.model ?? []) as readonly Result[];
  if (!message?.isError) return raw;
  const own = read(raw);
  const said: string[] = [];
  const show = (text: string) => {
    const shown = own(text, undefined, UNSCRUBBED);
    said.push(shown);
    return shown;
  };
  const split = framing(message.content as string | readonly Part[] | undefined, raw.data);
  const parts = typeof split.content === 'string' ? [] : [...(split.content ?? [])];
  const output =
    typeof split.content === 'string'
      ? split.content
      : parts.map((part) => (part.type === 'text' ? (part.text ?? '') : '')).join('');
  const whole = output ? show(output) : '';
  const stored = (raw.data as { diagnostics?: unknown } | undefined)?.diagnostics;
  const listed = (Array.isArray(stored) ? stored : split.diagnostics) as Part[];
  const notes = listed.map((item) => ({
    severity: String((item as { severity?: unknown }).severity),
    message: show(String((item as { message?: unknown }).message ?? '')),
  }));
  const first = parts.findIndex((part) => part.type === 'text');
  const content =
    typeof split.content === 'string'
      ? whole
      : [
          ...parts.map((part, at) =>
            part.type === 'text' ? { ...part, text: at === first ? whole : '' } : part
          ),
          ...(split.diagnostics.length ? [{ type: 'text', text: rendered(notes) }] : []),
        ];
  const details = shownDetails(message.details, show);
  const { details: _details, content: _content, ...rest } = message;
  const { data: _data, ...entry } = raw;
  const shown = {
    ...entry,
    model: [{ ...rest, content, ...(details ? { details } : {}) }, ...more],
    ...(Array.isArray(stored) ? { data: { diagnostics: notes } } : {}),
  } as unknown as EntryRecord;
  const key = said.join('\u0000');
  const known = projected.get(raw);
  if (known?.key === key) return known.entry;
  projected.set(raw, { key, entry: shown });
  return shown;
}

function guestData(data: unknown, own: ReadText, keys: readonly string[]): unknown {
  if (!data || typeof data !== 'object') return data;
  let next = data as Json;
  for (const key of keys) {
    const text = next[key];
    if (typeof text === 'string' && text)
      next = within(next, key, own(text, undefined, UNSCRUBBED));
  }
  return next;
}

const waiting =
  (read: ReadText): ReadText =>
  (text, lick, failed) =>
    read(text, lick, failed) || (text ? WAITING : '');

function guestEntry(raw: EntryRecord, read: Reader): EntryRecord {
  const own = waiting(read(raw));
  if (raw.kind === ASKED_KIND)
    return within(raw, 'data', guestData(raw.data, own, ['name', 'text']));
  const model = each(raw.model as readonly Message[] | undefined, (message) =>
    within(message, 'content', content(message.content, true, own, UNSCRUBBED))
  );
  return within(within(raw, 'model', model), 'data', guestData(raw.data, own, ['name']));
}

function record(raw: EntryRecord, read: Reader, remote = false): EntryRecord {
  if (raw.kind === JUDGE_KIND && !remote) return within(raw, 'data', said(raw.data, 'error', read));
  if (raw.kind === 'pi.tool-result') return failedResult(raw, read);
  if (!remote && (raw.kind === ASKED_KIND || raw.kind === GUEST_INPUT_KIND))
    return guestEntry(raw, read);
  const marker = raw.kind === 'pi.reset' || raw.kind === 'pi.compaction';
  const assistant = raw.kind === 'pi.assistant';
  if (!raw.model?.length || (!assistant && raw.kind !== 'pi.user' && (remote || !marker)))
    return raw;
  const own = read(raw);
  const model = each(raw.model as readonly Message[], (message) => {
    if (!assistant) return within(message, 'content', content(message.content, marker, own));
    if (remote && message.stopReason !== 'error') return without(message, 'diagnostics');
    return answer(message, read);
  });
  return within(raw, 'model', model);
}

const blank: Reader = () => () => '';

export const SHOWN_KIND = 'slicc.shown';

export const maskedEntry = (entry: EntryRecord): EntryRecord => record(entry, blank);

export function shownEpoch(view: ConversationView | undefined): number | undefined {
  const epoch = (view?.docs[SHOWN_KIND] as { epoch?: unknown } | undefined)?.epoch;
  return typeof epoch === 'number' ? epoch : undefined;
}

function renderWith(view: ConversationView, read: Reader): ConversationView {
  const entries = view.entries.map((item) => record(item, read));
  const queue = view.docs['pi.inbox'] as { items?: Item[] } | undefined;
  const items = each(queue?.items, (item) => {
    const own = read(item);
    const entry = item.entry && record(item.entry, read);
    const guest = item.entry?.kind === GUEST_INPUT_KIND;
    const said = content(item.content, guest, guest ? waiting(own) : own, UNSCRUBBED);
    return within(within(item, 'entry', entry), 'content', said);
  });
  const doc = view.docs['pi.live'] as Live | undefined;
  const shownLive = doc && live(doc, read);
  const kept = items === queue?.items && shownLive === doc;
  if (kept && entries.every((item, i) => item === view.entries[i])) return view;
  return {
    ...view,
    entries,
    docs: kept
      ? view.docs
      : ({
          ...view.docs,
          ...(items === queue?.items ? {} : { 'pi.inbox': { ...queue, items } }),
          ...(shownLive === doc ? {} : { 'pi.live': shownLive }),
        } as ConversationView['docs']),
  };
}

export const maskedView = (view: ConversationView): ConversationView => renderWith(view, blank);

function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

const keyOf = (text: string, lick?: Lick, failed?: string) =>
  (lick ? 'l' : failed === undefined ? 't' : 'e') + text;

async function shown(text: string, lick: Lick | undefined, signal: AbortSignal): Promise<string> {
  if (!lick) return scrubbed(text, signal);
  await scrubHold().ready(signal);
  const { source, title, text: line, body, summary, report } = lick;
  const safe = await scrubValues({ source, title, text: line, body, summary, report }, { signal });
  return formatLick({ ...lick, ...safe });
}

type Waiter = () => void;

type Owned = {
  text: string;
  value: string | undefined;
  settled: boolean;
  started: boolean;
  waiters: Set<Waiter>;
  stop: AbortController;
  epoch: number;
};

const HELD: Shown = { text: HELD_ERROR };

class LooseTexts {
  epoch = 0;
  closed = false;
  #flying = new Map<string, Owned>();
  #queued: Owned[] = [];
  #active = 0;
  #results = new Map<string, string>();
  readonly #life: () => AbortSignal;

  constructor(life: () => AbortSignal) {
    this.#life = life;
  }

  get flying(): number {
    return this.#flying.size;
  }

  reset(): void {
    this.epoch += 1;
    this.#results = new Map();
    this.#abandonAll();
  }

  close(): void {
    this.closed = true;
    this.#abandonAll();
  }

  #abandonAll(): void {
    const cells = [...this.#flying.values()];
    this.#flying = new Map();
    this.#queued = [];
    for (const cell of cells) this.#abandon(cell);
  }

  #remember(text: string, value: string): void {
    this.#results.delete(text);
    this.#results.set(text, value);
    if (this.#results.size > LOOSE_MAX)
      this.#results.delete(this.#results.keys().next().value as string);
  }

  #cell(text: string): Owned | string {
    const hit = this.#results.get(text);
    if (hit !== undefined) {
      this.#remember(text, hit);
      return hit;
    }
    const known = this.#flying.get(text);
    if (known) return known;
    const cell: Owned = {
      text,
      value: undefined,
      settled: false,
      started: false,
      waiters: new Set(),
      stop: new AbortController(),
      epoch: this.epoch,
    };
    this.#flying.set(text, cell);
    this.#queued.push(cell);
    this.#pump();
    return cell;
  }

  #pump(): void {
    while (this.#active < IN_FLIGHT_MAX && this.#queued.length) {
      const cell = this.#queued.shift() as Owned;
      if (!cell.settled) this.#start(cell);
    }
  }

  #start(cell: Owned): void {
    cell.started = true;
    this.#active += 1;
    const signal = AbortSignal.any([this.#life(), cell.stop.signal]);
    shown(cell.text, undefined, signal).then(
      (value) => this.#finish(cell, value),
      () => this.#finish(cell, UNSCRUBBED)
    );
  }

  #settle(cell: Owned): void {
    cell.settled = true;
    if (this.#flying.get(cell.text) === cell) this.#flying.delete(cell.text);
    if (cell.started) this.#active -= 1;
    const waiters = [...cell.waiters];
    cell.waiters.clear();
    this.#pump();
    for (const wake of waiters) wake();
  }

  #finish(cell: Owned, value: string): void {
    if (cell.settled) return;
    cell.value = value;
    if (cell.epoch === this.epoch && !this.closed) this.#remember(cell.text, value);
    this.#settle(cell);
  }

  #abandon(cell: Owned): void {
    if (cell.settled) return;
    cell.stop.abort();
    this.#settle(cell);
  }

  #wait(cell: Owned, signal?: AbortSignal): Promise<void> {
    if (cell.settled) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const leave = () => {
        cell.waiters.delete(wake);
        if (!cell.waiters.size) this.#abandon(cell);
        reject(signal?.reason);
      };
      const wake = () => {
        signal?.removeEventListener('abort', leave);
        resolve();
      };
      cell.waiters.add(wake);
      if (signal?.aborted) return leave();
      signal?.addEventListener('abort', leave, { once: true });
    });
  }

  async error(text: string, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    for (;;) {
      const got = this.#cell(text);
      if (typeof got === 'string') return got;
      await this.#wait(got, signal);
      if (this.closed) return UNSCRUBBED;
      if (got.epoch === this.epoch) return got.value || UNSCRUBBED;
    }
  }

  async slot(text: string, signal?: AbortSignal): Promise<Shown> {
    if (this.closed) return HELD;
    const got = this.#cell(text);
    if (typeof got === 'string') return { text: got, epoch: this.epoch };
    await this.#wait(got, signal);
    if (this.closed || got.epoch !== this.epoch || got.value === undefined) return HELD;
    return { text: got.value, epoch: got.epoch };
  }
}

export function deviceText(floor: Floor | undefined, refresh: () => void) {
  type Cell = { value: string; ready: Promise<void> };
  let cache = new WeakMap<object, Map<string, Cell>>();
  let life = new AbortController();
  const loose = new LooseTexts(() => life.signal);
  let closed = false;
  let scheduled = false;
  const changed = () => {
    if (scheduled || closed) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (!closed) refresh();
    });
  };
  let stamp = '';
  let stamped = new WeakMap<ConversationView, ConversationView>();
  const off = floor?.subscribe(({ version, needed }) => {
    const next = `${version}:${needed}`;
    if (stamp === next) return;
    stamp = next;
    life.abort();
    life = new AbortController();
    cache = new WeakMap();
    stamped = new WeakMap();
    loose.reset();
    refresh();
  });
  const identity = () => (floor ? floor.value.needed === false : !scrubbing());
  const reader =
    (waits?: Set<Promise<void>>): Reader =>
    (owner) =>
    (text, lick, failed) => {
      if (closed) return '';
      if (identity()) return text;
      const key = keyOf(text, lick, failed);
      let cells = cache.get(owner);
      if (!cells) {
        cells = new Map();
        cache.set(owner, cells);
      }
      let cell = cells.get(key);
      if (!cell) {
        const generation = cache;
        const fresh: Cell = {
          value: '',
          ready: shown(text, lick, life.signal)
            .catch(() => failed ?? '')
            .then((value) => {
              if (generation !== cache || closed) return;
              fresh.value = value;
              if (value) changed();
            }),
        };
        cells.set(key, fresh);
        cell = fresh;
      }
      waits?.add(cell.ready);
      return cell.value;
    };
  const settle = async <T>(build: (read: Reader) => T, signal?: AbortSignal): Promise<T> => {
    for (;;) {
      const generation = cache;
      const waits = new Set<Promise<void>>();
      build(reader(waits));
      await abortable(Promise.all(waits), signal);
      if (closed || generation === cache) return build(reader());
    }
  };
  const render = (view: ConversationView): ConversationView => {
    const shown = renderWith(view, reader());
    const known = stamped.get(shown);
    if (known) return known;
    const docs = { ...shown.docs, [SHOWN_KIND]: { epoch: loose.epoch } };
    const next = { ...shown, docs } as ConversationView;
    stamped.set(shown, next);
    return next;
  };
  return {
    view: render,
    entries: (records: readonly EntryRecord[]) =>
      settle((read) => records.map((item) => record(item, read))),
    paged: async (records: readonly EntryRecord[]) => {
      let epoch = loose.epoch;
      const entries = await settle((read) => {
        epoch = loose.epoch;
        return records.map((item) => record(item, read));
      });
      return { entries, epoch };
    },
    remote: (records: readonly EntryRecord[]) =>
      settle((read) => records.map((item) => record(item, read, true))),
    plain: identity,
    epoch: () => loose.epoch,
    flying: () => loose.flying,
    error: (text: string, signal?: AbortSignal) =>
      identity() ? Promise.resolve(text) : loose.error(text, signal),
    slot: (text: string, signal?: AbortSignal): Promise<Shown> =>
      identity() ? Promise.resolve({ text, epoch: loose.epoch }) : loose.slot(text, signal),
    close() {
      closed = true;
      loose.close();
      life.abort();
      off?.();
      cache = new WeakMap();
    },
  };
}
