import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  type ConversationId,
  type DocumentWatch,
  type Harness,
  LiveDoc,
  type LiveState,
} from '@earendil-works/pi-durable';
import { runTaints } from './guard.ts';

type Reader = Pick<Harness, 'snapshot' | 'submission' | 'watchDoc'>;
type Live = Readonly<LiveState> | undefined;
type Handle = DocumentWatch<LiveState>;
type Watching = { seats: Set<string>; key: string | null | undefined; handle: Promise<Handle> };

export type GuestRuns = {
  used(seat: string, conversation: ConversationId): void;
  forget(seat: string): void;
};

export function guestRuns(
  harness: Promise<Reader>,
  rest: (seat: { id: string }) => Promise<unknown>
): GuestRuns {
  const over = (id: string) => void rest({ id }).catch(() => undefined);
  const watched = new Map<ConversationId, Watching>();
  const held = (seat: string) => [...watched.values()].some(({ seats }) => seats.has(seat));
  const unwatch = (conversation: ConversationId, watching: Watching) => {
    if (watching.seats.size || watched.get(conversation) !== watching) return;
    watched.delete(conversation);
    void watching.handle.then((handle) => handle.stop()).catch(() => undefined);
  };
  const check = async (conversation: ConversationId, watching: Watching, live: Live) => {
    const key = live?.run ? live.run.inputs.join(',') : null;
    if (key === watching.key) return;
    watching.key = key;
    const taints =
      key === null ? [] : await runTaints(await harness, conversation, BACKGROUND_CONTEXT);
    if (watching.key !== key || watched.get(conversation) !== watching) return;
    const working = new Set(taints.map(({ seat }) => seat));
    for (const seat of [...watching.seats]) {
      if (working.has(seat)) continue;
      watching.seats.delete(seat);
      if (!held(seat)) over(seat);
    }
    unwatch(conversation, watching);
  };
  const watching = (conversation: ConversationId): Watching => {
    const known = watched.get(conversation);
    if (known) return known;
    const made: Watching = {
      seats: new Set(),
      key: undefined,
      handle: harness.then(async (reader) => {
        const handle = await reader.watchDoc(LiveDoc, conversation, BACKGROUND_CONTEXT);
        if (!handle) throw new Error('the conversation is gone');
        handle.start(async (call) => {
          if (call.kind === 'value')
            await check(conversation, made, call.value).catch(() => undefined);
        });
        return handle;
      }),
    };
    watched.set(conversation, made);
    made.handle.catch(() => {
      if (watched.get(conversation) !== made) return;
      watched.delete(conversation);
      for (const seat of made.seats) if (!held(seat)) over(seat);
    });
    return made;
  };
  return {
    used(seat, conversation) {
      const known = watching(conversation);
      if (known.seats.has(seat)) return;
      known.seats.add(seat);
      void known.handle
        .then((handle) => {
          known.key = undefined;
          return check(conversation, known, handle.value);
        })
        .catch(() => undefined);
    },
    forget(seat) {
      for (const [conversation, known] of [...watched]) {
        known.seats.delete(seat);
        unwatch(conversation, known);
      }
    },
  };
}
