import type { Context } from '@earendil-works/chord/context';
import type {
  ConversationView,
  Harness,
  SubmissionId,
  SubmissionRecord,
} from '@earendil-works/pi-durable';
import type { Delivered } from './services.ts';
import { createState, type MutableState } from './state.ts';

type WhenBusy = 'steer' | 'followUp' | 'reject' | undefined;

export interface Deliveries {
  readonly state: MutableState<Record<string, Delivered>>;
  expect(submissionId: SubmissionId, whenBusy: WhenBusy): void;
  dispose(): void;
}

export function delivery(
  view: ConversationView | undefined,
  entry: number,
  whenBusy: WhenBusy,
  queued: boolean
): Delivered | undefined {
  const entries = view?.entries ?? [];
  const at = entries.findIndex((candidate) => Number(candidate.id) === entry);
  if (at < 0) return undefined;
  if (entries[at - 1]?.kind === 'pi.tool-result') return 'steer';
  if (!queued) return 'run';
  return whenBusy === 'followUp' ? 'follow-up' : 'steer';
}

type Pending = { whenBusy: WhenBusy; queued: boolean; entry?: number };

export function trackDeliveries(
  harness: Pick<Harness, 'submission' | 'observeCommits'>,
  view: {
    readonly value: ConversationView | undefined;
    subscribe(listener: () => void): () => void;
  },
  context: Context
): Deliveries {
  const state = createState<Record<string, Delivered>>({});
  const pending = new Map<SubmissionId, Pending>();
  const show = () => {
    for (const [id, { entry, whenBusy, queued }] of pending) {
      if (entry === undefined) continue;
      const delivered = delivery(view.value, entry, whenBusy, queued);
      if (!delivered) continue;
      pending.delete(id);
      state.change(context, (draft) => {
        draft[String(entry)] = delivered;
      });
    }
  };
  const take = (id: SubmissionId, record: SubmissionRecord | undefined) => {
    const item = pending.get(id);
    if (!item) return;
    if (record?.status === 'queued') {
      item.queued = true;
      return;
    }
    if (!record || !('entry' in record) || record.entry === undefined) {
      pending.delete(id);
      return;
    }
    item.entry = Number(record.entry);
    show();
  };
  const commits = harness.observeCommits({
    advance({ changes }) {
      for (const change of changes)
        if (change.type === 'submission') take(change.value.id, change.value);
    },
    end() {},
  });
  const off = view.subscribe(show);
  return {
    state,
    expect(submissionId, whenBusy) {
      pending.set(submissionId, { whenBusy, queued: false });
      void harness
        .submission(submissionId, context)
        .then((submission) => submission?.status(context))
        .then((record) => take(submissionId, record))
        .catch(() => undefined);
    },
    dispose() {
      off();
      commits.detach();
    },
  };
}
