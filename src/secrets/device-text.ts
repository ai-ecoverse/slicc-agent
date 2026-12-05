import type { ConversationView, EntryRecord } from '@earendil-works/pi-durable';
import { JUDGE_KIND } from '../approvals/aligned.ts';
import { formatLick, type Lick, parseLick } from '../licks/lick.ts';
import type { Floor } from './projection.ts';
import { scrubbing, scrubHold, scrubValues } from './scrub.ts';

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
type Message = { content?: unknown; stopReason?: unknown };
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

function content(value: unknown, marker: boolean, read: ReadText): unknown {
  const text = (value: string) => {
    if (marker) return read(value);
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

function record(raw: EntryRecord, read: Reader, remote = false): EntryRecord {
  if (raw.kind === JUDGE_KIND && !remote) return within(raw, 'data', said(raw.data, 'error', read));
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

type Owned = {
  text: string;
  value: string | undefined;
  ready: Promise<void>;
  refs: number;
  stop: AbortController;
  epoch: number;
};

const HELD: Shown = { text: HELD_ERROR };

class LooseTexts {
  epoch = 0;
  closed = false;
  #flying = new Map<string, Owned>();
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
    this.#flying = new Map();
    this.#results = new Map();
  }

  #remember(text: string, value: string): void {
    this.#results.delete(text);
    this.#results.set(text, value);
    if (this.#results.size > LOOSE_MAX)
      this.#results.delete(this.#results.keys().next().value as string);
  }

  #acquire(text: string): Owned | string {
    const hit = this.#results.get(text);
    if (hit !== undefined) {
      this.#remember(text, hit);
      return hit;
    }
    let cell = this.#flying.get(text);
    if (!cell) {
      if (this.closed || this.#flying.size >= IN_FLIGHT_MAX) return HELD_ERROR;
      cell = this.#start(text);
    }
    cell.refs += 1;
    return cell;
  }

  #start(text: string): Owned {
    const stop = new AbortController();
    const map = this.#flying;
    const fresh: Owned = {
      text,
      value: undefined,
      refs: 0,
      stop,
      epoch: this.epoch,
      ready: Promise.resolve(),
    };
    fresh.ready = shown(text, undefined, AbortSignal.any([this.#life(), stop.signal]))
      .catch(() => UNSCRUBBED)
      .then((value) => {
        if (map.get(text) === fresh) map.delete(text);
        if (stop.signal.aborted) return;
        fresh.value = value;
        if (fresh.epoch === this.epoch && !this.closed) this.#remember(text, value);
      });
    map.set(text, fresh);
    return fresh;
  }

  #release(cell: Owned): void {
    cell.refs -= 1;
    if (cell.refs > 0 || cell.value !== undefined) return;
    cell.stop.abort();
    if (this.#flying.get(cell.text) === cell) this.#flying.delete(cell.text);
  }

  async #held(cell: Owned, signal?: AbortSignal): Promise<void> {
    try {
      await abortable(cell.ready, signal);
    } finally {
      this.#release(cell);
    }
  }

  async error(text: string, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted();
    for (;;) {
      const got = this.#acquire(text);
      if (typeof got === 'string') return got;
      await this.#held(got, signal);
      if (this.closed) return UNSCRUBBED;
      if (got.epoch === this.epoch) return got.value || UNSCRUBBED;
    }
  }

  async slot(text: string, signal?: AbortSignal): Promise<Shown> {
    const got = this.#acquire(text);
    if (typeof got === 'string')
      return got === HELD_ERROR ? HELD : { text: got, epoch: this.epoch };
    await this.#held(got, signal);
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
  const off = floor?.subscribe(({ version, needed }) => {
    const next = `${version}:${needed}`;
    if (stamp === next) return;
    stamp = next;
    life.abort();
    life = new AbortController();
    cache = new WeakMap();
    loose.reset();
    refresh();
  });
  const reader =
    (waits?: Set<Promise<void>>): Reader =>
    (owner) =>
    (text, lick, failed) => {
      if (closed) return '';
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
  const identity = () => !scrubbing() || floor?.value.needed === false;
  const render = (view: ConversationView): ConversationView => {
    const read = reader();
    const entries = view.entries.map((item) => record(item, read));
    const queue = view.docs['pi.inbox'] as { items?: Item[] } | undefined;
    const items = each(queue?.items, (item) => {
      const own = read(item);
      const entry = item.entry && record(item.entry, read);
      return within(within(item, 'entry', entry), 'content', content(item.content, false, own));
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
  };
  return {
    view: render,
    entries: (records: readonly EntryRecord[]) =>
      settle((read) => records.map((item) => record(item, read))),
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
      loose.closed = true;
      life.abort();
      off?.();
      cache = new WeakMap();
    },
  };
}
