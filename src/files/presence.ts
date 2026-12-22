import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { Harness } from '@earendil-works/pi-durable';
import { GuestsDoc } from '../guests/seats.ts';
import { TaintTagDoc, taggedTaints } from '../guests/tags.ts';
import type { Presence } from '../kernel/presence.ts';
import { CLEAN_TAG } from '../kernel/sightings.ts';
import { advanced, type Here } from './around.ts';
import { type FileTrust, FileTrustDoc } from './doc.ts';

export async function started(harness: Pick<Harness, 'commit'>, at: number): Promise<void> {
  await harness.commit(async (tx) => {
    const doc = await tx.doc(FileTrustDoc);
    doc.since ??= at;
    const { seats } = await tx.doc(GuestsDoc);
    const { tags } = await tx.doc(TaintTagDoc);
    if (Object.keys(seats).length || Object.keys(tags).length) doc.guests ??= doc.since;
    if (doc.guests !== undefined) return;
    if (doc.spans.length) doc.spans = [];
    for (const record of Object.values(doc.files)) if (record.mark) delete record.mark;
    for (const known of Object.values(doc.wrote)) known.tag ??= CLEAN_TAG;
  }, BACKGROUND_CONTEXT);
}

export interface PresenceLogOptions {
  harness: Pick<Harness, 'snapshot'>;
  commit(change: (doc: FileTrust) => void): Promise<void>;
  read(context: Context): Promise<Readonly<FileTrust>>;
  now(): number;
}

export function presenceLog({ harness, commit, read, now }: PresenceLogOptions) {
  let last: { present: readonly Presence[]; from: number } = { present: [], from: 0 };
  let counted: boolean | undefined;
  const note = async (present: readonly Presence[], from: number, guests: boolean) => {
    const at = now();
    const here: Here[] = [];
    for (const { uid, tags, strange } of present) {
      const taints = await taggedTaints(harness, tags, BACKGROUND_CONTEXT);
      const unknown = strange && guests;
      if (unknown || taints.length) here.push({ uid, taints, unknown });
    }
    const { spans } = await read(BACKGROUND_CONTEXT);
    if (!here.length && spans.every(({ to }) => to !== null)) return;
    await commit((doc) => {
      doc.spans = advanced(doc.spans, here, from, at);
    });
  };
  const caughtUp = async (): Promise<boolean> => {
    const { guests } = await read(BACKGROUND_CONTEXT);
    const before = counted;
    counted = guests !== undefined;
    if (before === false && counted)
      await note(last.present, Math.max(last.from, guests as number), true);
    return counted;
  };
  return {
    caughtUp,
    async changed(present: readonly Presence[], from: number) {
      const guests = await caughtUp();
      last = { present, from };
      await note(present, from, guests);
    },
  };
}
