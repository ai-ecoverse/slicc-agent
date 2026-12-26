import type { ConversationView, EntryRecord, JsonObject } from '@earendil-works/pi-durable';
import { withoutIntents } from '../intent/said.ts';
import { entryLick } from '../licks/state.ts';
import { SHOWN_KIND } from '../secrets/device-text.ts';
import { GATED_KIND, type GatedCall, GUEST_INPUT_KIND, TAINTED_KIND } from './attribution.ts';
import type { SeatRecord } from './seats.ts';

const SHOWN = new Set([
  'pi.user',
  'pi.assistant',
  'pi.tool-result',
  'pi.compaction',
  'slicc.rewound',
  'slicc.from',
  GUEST_INPUT_KIND,
  TAINTED_KIND,
  GATED_KIND,
]);

export const EMPTY_VIEW = {
  conversation: {},
  entries: [],
  docs: {},
} as unknown as ConversationView;

type InboxItem = { mode?: string; entry?: { kind?: string; data?: { seat?: unknown } } };

const own = (seat: string) => (item: InboxItem) =>
  item.entry?.kind === GUEST_INPUT_KIND && item.entry.data?.seat === seat;

function shownMessage<T>(message: T): T {
  const content = (message as { content?: unknown } | undefined)?.content;
  return Array.isArray(content) ? { ...message, content: withoutIntents(content) } : message;
}

type Details = { ran?: { intent?: unknown } };

function unsaid<T>(message: T): T {
  const details = (message as { details?: Details } | undefined)?.details;
  if (details?.ran?.intent === undefined) return message;
  const { intent: _, ...ran } = details.ran;
  return { ...message, details: { ...details, ran } };
}

function shownEntry(entry: EntryRecord): EntryRecord {
  if (entry.kind === TAINTED_KIND) return { ...entry, data: {} };
  if (entry.kind === GATED_KIND)
    return { ...entry, data: { callId: String((entry.data as Partial<GatedCall>)?.callId) } };
  if (entry.kind === 'pi.compaction') {
    const { model: _, ...rest } = entry;
    return rest;
  }
  if (entry.kind === 'pi.tool-result' && entry.model)
    return { ...entry, model: entry.model.map(unsaid) };
  if (entry.kind !== 'pi.assistant' || !entry.model) return entry;
  return { ...entry, model: entry.model.map(shownMessage) };
}

type Block = { type?: string; id?: string };
type Task = { taskId?: number };
type Slot = { callId: string; parentCallId?: string };

type Live = {
  run?: Task;
  generation?: { attempt?: number; message?: JsonObject };
  tools?: Slot[];
  nestedTools?: Slot[];
  compactions?: Task[];
  runFailure?: Task;
  compactionFailure?: Task;
};

type Seat = Pick<SeatRecord, 'id' | 'createdAt' | 'start'>;

const NEVER = Number.MAX_SAFE_INTEGER;

function sinceStart(seat: Seat, placed: ReadonlySet<number>) {
  const after = seat.start?.after ?? NEVER;
  const licks = new Set(seat.start?.licks);
  const calls = new Set<string>();
  const begun = (item: Task | undefined) => Number(item?.taskId ?? 0) > after;
  const starts = (entry: EntryRecord): boolean => {
    if (entry.id <= after || placed.has(entry.id)) return false;
    const message = entry.model?.[0] as
      | { timestamp?: number; toolCallId?: string; content?: Block[] }
      | undefined;
    if (entry.kind === 'pi.tool-result') return calls.has(String(message?.toolCallId));
    if (entry.kind === 'pi.user') return !licks.size || !licks.has(String(entryLick(entry)?.id));
    if (entry.kind !== 'pi.assistant') return true;
    if (entry.byTaskId === undefined) return Number(message?.timestamp) >= seat.createdAt;
    return entry.byTaskId > after;
  };
  const entry = (entry: EntryRecord): boolean => {
    if (!starts(entry)) return false;
    if (entry.kind === 'pi.assistant')
      for (const block of (entry.model?.[0]?.content ?? []) as Block[])
        if (block.type === 'toolCall') calls.add(String(block.id));
    return true;
  };
  const nested = (slot: Slot): boolean => {
    if (!calls.has(String(slot.parentCallId))) return false;
    calls.add(slot.callId);
    return true;
  };
  const live = (doc: Live): Live => {
    const { generation, tools, nestedTools, compactions, runFailure, compactionFailure, ...rest } =
      doc;
    const message = generation?.message;
    return {
      ...rest,
      ...(generation && begun(doc.run)
        ? { generation: { ...generation, ...(message ? { message: shownMessage(message) } : {}) } }
        : {}),
      ...(tools ? { tools: tools.filter((slot) => calls.has(slot.callId)) } : {}),
      ...(nestedTools ? { nestedTools: nestedTools.filter(nested) } : {}),
      ...(compactions ? { compactions: compactions.filter(begun) } : {}),
      ...(begun(runFailure) ? { runFailure } : {}),
      ...(begun(compactionFailure) ? { compactionFailure } : {}),
    };
  };
  return { entry, live };
}

export function guestView(
  view: ConversationView | undefined,
  seat: Seat,
  placed: ReadonlySet<number> = new Set()
): ConversationView {
  if (!view) return EMPTY_VIEW;
  const since = sinceStart(seat, placed);
  const told = view.entries.filter((entry) => SHOWN.has(entry.kind) || entry.kind === 'slicc.v6');
  const entries = told.filter((entry) => SHOWN.has(entry.kind) && since.entry(entry));
  const docs: Record<string, JsonObject> = {};
  const live = view.docs['pi.live'] as Live | undefined;
  if (live) docs['pi.live'] = since.live(live) as JsonObject;
  const agent = view.docs['pi.agent'] as { model?: JsonObject; thinkingLevel?: string } | undefined;
  if (agent)
    docs['pi.agent'] = {
      ...(agent.model ? { model: agent.model } : {}),
      ...(agent.thinkingLevel ? { thinkingLevel: agent.thinkingLevel } : {}),
    };
  const shown = view.docs[SHOWN_KIND];
  if (shown) docs[SHOWN_KIND] = shown;
  const inbox = view.docs['pi.inbox'] as { items?: InboxItem[] } | undefined;
  if (inbox) docs['pi.inbox'] = { items: (inbox.items ?? []).filter(own(seat.id)) } as JsonObject;
  const earlier = view.before ?? (entries.length < told.length ? told[0]?.id : undefined);
  return {
    conversation: view.conversation,
    entries: entries.map(shownEntry),
    ...(earlier === undefined ? {} : { before: earlier }),
    docs,
  };
}
