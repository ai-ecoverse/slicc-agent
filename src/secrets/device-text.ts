import type { ConversationView, EntryRecord } from '@earendil-works/pi-durable';
import { formatLick, type Lick, parseLick } from '../licks/lick.ts';
import type { Floor } from './projection.ts';
import { scrubHold, scrubText, scrubValues } from './scrub.ts';

export const UNSCRUBBED = 'The error text could not be scrubbed.';

type Message = { content?: unknown };
type Item = { content?: unknown; entry?: EntryRecord };
type Retry = { error?: unknown };
type Live = {
  generation?: { message?: object; retry?: Retry };
  runFailure?: object;
  compactionFailure?: object;
  compactions?: { retry?: Retry }[];
};

type ReadText = (text: string, lick?: Lick, failed?: string) => string;
type Reader = (owner: object) => ReadText;

function said<T>(item: T, key: string, read: Reader): T {
  const text = (item as Record<string, unknown> | undefined)?.[key];
  if (typeof text !== 'string' || !text) return item;
  const shown = read(item as object)(text, undefined, UNSCRUBBED);
  return shown === text ? item : { ...item, [key]: shown };
}

const within = <T>(item: T, key: string, next: unknown): T =>
  (item as Record<string, unknown>)[key] === next ? item : { ...item, [key]: next };

function live(doc: Live, read: Reader): Live {
  const { generation, compactions } = doc;
  let next = within(doc, 'runFailure', said(doc.runFailure, 'detail', read));
  next = within(next, 'compactionFailure', said(doc.compactionFailure, 'error', read));
  if (generation) {
    const waited = within(generation, 'retry', said(generation.retry, 'error', read));
    const partial = said(waited.message, 'errorMessage', read);
    next = within(next, 'generation', within(waited, 'message', partial));
  }
  if (!compactions) return next;
  const rows = compactions.map((row) => within(row, 'retry', said(row.retry, 'error', read)));
  return rows.every((row, i) => row === compactions[i]) ? next : { ...next, compactions: rows };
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

function record(raw: EntryRecord, read: ReadText): EntryRecord {
  const marker = raw.kind === 'pi.reset' || raw.kind === 'pi.compaction';
  const answer = raw.kind === 'pi.assistant';
  if (!raw.model?.length || (!marker && !answer && raw.kind !== 'pi.user')) return raw;
  let changed = false;
  const model = (raw.model as readonly Message[]).map((message) => {
    if (answer) {
      const next = said(message, 'errorMessage', () => read);
      changed ||= next !== message;
      return next;
    }
    const next = content(message.content, marker, read);
    if (next === message.content) return message;
    changed = true;
    return { ...message, content: next };
  });
  return changed ? ({ ...raw, model } as unknown as EntryRecord) : raw;
}

async function shown(text: string, lick: Lick | undefined, signal: AbortSignal): Promise<string> {
  await scrubHold().ready(signal);
  if (!lick) return scrubText(text, { signal });
  const { source, title, text: line, body, summary, report } = lick;
  const safe = await scrubValues({ source, title, text: line, body, summary, report }, { signal });
  return formatLick({ ...lick, ...safe });
}

export function deviceText(floor: Floor | undefined, refresh: () => void) {
  type Cell = { value: string; ready: Promise<void> };
  let cache = new WeakMap<object, Map<string, Cell>>();
  let life = new AbortController();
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
    refresh();
  });
  const reader =
    (owner: object, waits?: Set<Promise<void>>): ReadText =>
    (text, lick, failed) => {
      if (closed) return '';
      const key = (lick ? 'l' : failed === undefined ? 't' : 'e') + text;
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
  const render = (view: ConversationView, waits?: Set<Promise<void>>): ConversationView => {
    const read: Reader = (owner) => reader(owner, waits);
    const entries = view.entries.map((item) => record(item, read(item)));
    const queue = view.docs['pi.inbox'] as { items?: Item[] } | undefined;
    const items = queue?.items?.map((item) => {
      const own = read(item);
      const entry = item.entry && record(item.entry, own);
      const next = content(item.content, false, own);
      return entry === item.entry && next === item.content
        ? item
        : {
            ...item,
            ...(entry ? { entry } : {}),
            ...(next !== undefined ? { content: next } : {}),
          };
    });
    const same = items?.every((item, i) => item === queue?.items?.[i]) ?? true;
    const doc = view.docs['pi.live'] as Live | undefined;
    const shownLive = doc && live(doc, read);
    const kept = same && shownLive === doc;
    if (kept && entries.every((item, i) => item === view.entries[i])) return view;
    return {
      ...view,
      entries,
      docs: kept
        ? view.docs
        : ({
            ...view.docs,
            ...(same ? {} : { 'pi.inbox': { ...queue, items } }),
            ...(shownLive === doc ? {} : { 'pi.live': shownLive }),
          } as ConversationView['docs']),
    };
  };
  return {
    view: (view: ConversationView) => render(view),
    async settled(view: ConversationView): Promise<ConversationView> {
      const waits = new Set<Promise<void>>();
      render(view, waits);
      await Promise.all(waits);
      return render(view);
    },
    async entries(records: readonly EntryRecord[]): Promise<EntryRecord[]> {
      const waits = new Set<Promise<void>>();
      for (const item of records) record(item, reader(item, waits));
      await Promise.all(waits);
      return records.map((item) => record(item, reader(item)));
    },
    error(text: string): Promise<string> {
      return shown(text, undefined, life.signal).catch(() => UNSCRUBBED);
    },
    close() {
      closed = true;
      life.abort();
      off?.();
      cache = new WeakMap();
    },
  };
}
