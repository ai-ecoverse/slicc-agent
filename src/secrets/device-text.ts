import type { ConversationView, EntryRecord } from '@earendil-works/pi-durable';
import { formatLick, type Lick, parseLick } from '../licks/lick.ts';
import type { Floor } from './projection.ts';
import { scrubHold, scrubText, scrubValues } from './scrub.ts';

type Message = { content?: unknown };
type Item = { content?: unknown; entry?: EntryRecord };

type ReadText = (text: string, lick?: Lick) => string;
const hidden = () => '';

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
  if (!raw.model?.length || (!marker && raw.kind !== 'pi.user')) return raw;
  let changed = false;
  const model = (raw.model as readonly Message[]).map((message) => {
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
    (text, lick) => {
      if (closed) return '';
      const key = (lick ? 'l' : 't') + text;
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
            .catch(hidden)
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
  return {
    view(view: ConversationView): ConversationView {
      const entries = view.entries.map((item) => record(item, reader(item)));
      const queue = view.docs['pi.inbox'] as { items?: Item[] } | undefined;
      const items = queue?.items?.map((item) => {
        const read = reader(item);
        const entry = item.entry && record(item.entry, read);
        const next = content(item.content, false, read);
        return entry === item.entry && next === item.content
          ? item
          : {
              ...item,
              ...(entry ? { entry } : {}),
              ...(next !== undefined ? { content: next } : {}),
            };
      });
      const same = items?.every((item, i) => item === queue?.items?.[i]) ?? true;
      if (same && entries.every((item, i) => item === view.entries[i])) return view;
      return {
        ...view,
        entries,
        docs: same ? view.docs : { ...view.docs, 'pi.inbox': { ...queue, items } as never },
      };
    },
    async entries(records: readonly EntryRecord[]): Promise<EntryRecord[]> {
      const waits = new Set<Promise<void>>();
      for (const item of records) record(item, reader(item, waits));
      await Promise.all(waits);
      return records.map((item) => record(item, reader(item)));
    },
    close() {
      closed = true;
      life.abort();
      off?.();
      cache = new WeakMap();
    },
  };
}
