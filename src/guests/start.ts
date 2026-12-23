import type { Context } from '@earendil-works/chord/context';
import {
  type ConversationId,
  type ConversationView,
  type Cursor,
  type Harness,
  InboxDoc,
  type SubmissionId,
  type Tx,
} from '@earendil-works/pi-durable';
import { LicksOutbox } from '../licks/licks.ts';
import { newestEntry } from '../memory/origin.ts';
import type { SeatStart } from './seats.ts';

const PAGE = 100;

async function newest(tx: Tx): Promise<number> {
  const [task] = (await tx.scanTasks({ order: 'descending' }, 1)).items;
  return Math.max(await newestEntry(tx), Number(task?.id ?? 0));
}

export async function startNow(tx: Tx, conversation: number | undefined): Promise<SeatStart> {
  const inputs =
    conversation === undefined
      ? []
      : (await tx.doc(InboxDoc, conversation as ConversationId)).items.map(({ id }) => Number(id));
  const licks = Object.values((await tx.doc(LicksOutbox)).queues).flatMap(({ pending }) =>
    pending ? [pending.lick.id] : []
  );
  return { after: await newest(tx), inputs, licks };
}

export async function startAt(
  tx: Tx,
  conversation: number | undefined,
  createdAt: number
): Promise<SeatStart> {
  let first: number | undefined;
  let cursor: Cursor | undefined;
  let earlier = conversation === undefined;
  while (!earlier) {
    const query = { conversationId: conversation as ConversationId };
    const page = await tx.scanEntries(query, PAGE, cursor);
    for (const entry of page.items) {
      const message = entry.model?.[0];
      if (!message || message.role === 'assistant') continue;
      earlier = message.timestamp < createdAt;
      if (earlier) break;
      first = Number(entry.id);
    }
    cursor = page.next;
    if (!cursor) break;
  }
  return { after: first === undefined ? await newest(tx) : first - 1, inputs: [], licks: [] };
}

type Waiting = { items?: { id: number }[] };
type Placed = { status: string; entry?: number } | undefined;

export function landing(
  inputs: readonly number[],
  status: (id: number) => Promise<Placed>
): {
  placed: ReadonlySet<number>;
  due(view: ConversationView | undefined): number[];
  settle(ids: readonly number[]): Promise<void>;
} {
  const left = new Set(inputs);
  const placed = new Set<number>();
  return {
    placed,
    due(view) {
      if (!view || !left.size) return [];
      const waiting = (view.docs['pi.inbox'] as Waiting | undefined)?.items ?? [];
      const queued = new Set(waiting.map(({ id }) => Number(id)));
      return [...left].filter((id) => !queued.has(id));
    },
    async settle(ids) {
      for (const id of ids) {
        const record = await status(id);
        if (record?.status === 'queued') continue;
        if (record?.entry !== undefined) placed.add(Number(record.entry));
        left.delete(id);
      }
    },
  };
}

export const statusIn =
  (harness: Pick<Harness, 'submission'>, context: Context) =>
  async (id: number): Promise<Placed> =>
    (await harness.submission(id as SubmissionId, context))?.status(context);
