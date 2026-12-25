import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  type ConversationId,
  type DocumentWatch,
  type Harness,
  LiveDoc,
  type LiveState,
} from '@earendil-works/pi-durable';

type Reader = Pick<Harness, 'snapshot' | 'watchDoc'>;
type Watching = {
  seats: Set<string>;
  run: string | null;
  handle: Promise<DocumentWatch<LiveState>>;
};

export type GuestRuns = {
  claim(seat: string, conversation: ConversationId): Promise<void>;
  forget(seat: string): void;
};

const runOf = (live: Readonly<LiveState> | undefined): string | null => {
  const first = live?.run?.inputs[0];
  return first === undefined ? null : String(first);
};

export function guestRuns(
  harness: Promise<Reader>,
  sweep: (seat: { id: string }) => Promise<unknown>
): GuestRuns {
  const watched = new Map<ConversationId, Watching>();
  const pending = new Map<string, Promise<unknown>>();
  const held = (seat: string) => [...watched.values()].some(({ seats }) => seats.has(seat));
  const over = (seat: string) => {
    if (held(seat)) return;
    const going = sweep({ id: seat }).catch(() => undefined);
    pending.set(seat, going);
    void going.then(() => {
      if (pending.get(seat) === going) pending.delete(seat);
    });
  };
  const release = (watching: Watching) => {
    const seats = [...watching.seats];
    watching.seats.clear();
    watching.run = null;
    for (const seat of seats) over(seat);
  };
  const unwatch = (conversation: ConversationId, watching: Watching) => {
    if (watching.seats.size || watched.get(conversation) !== watching) return;
    watched.delete(conversation);
    void watching.handle.then((handle) => handle.stop()).catch(() => undefined);
  };
  const read = async (conversation: ConversationId) =>
    runOf(await (await harness).snapshot(LiveDoc, conversation, BACKGROUND_CONTEXT));
  const verify = async (conversation: ConversationId, watching: Watching) => {
    const before = watching.run;
    if (before === null) return;
    const now = await read(conversation);
    if (now === before || watching.run !== before || watched.get(conversation) !== watching) return;
    release(watching);
    unwatch(conversation, watching);
  };
  const watching = (conversation: ConversationId): Watching => {
    const known = watched.get(conversation);
    if (known) return known;
    const made: Watching = {
      seats: new Set(),
      run: null,
      handle: harness.then(async (reader) => {
        const handle = await reader.watchDoc(LiveDoc, conversation, BACKGROUND_CONTEXT);
        if (!handle) throw new Error('the conversation is gone');
        handle.start(async (call) => {
          if (call.kind === 'value' && runOf(call.value) !== made.run)
            await verify(conversation, made).catch(() => undefined);
        });
        return handle;
      }),
    };
    watched.set(conversation, made);
    made.handle.then(
      () => verify(conversation, made).catch(() => undefined),
      () => {
        if (watched.get(conversation) !== made) return;
        watched.delete(conversation);
        release(made);
      }
    );
    return made;
  };
  return {
    async claim(seat, conversation) {
      const run = await read(conversation);
      const known = run === null ? watched.get(conversation) : watching(conversation);
      if (known && known.run !== run) release(known);
      if (known && run !== null) {
        known.run = run;
        known.seats.add(seat);
      }
      if (known) unwatch(conversation, known);
      await pending.get(seat);
    },
    forget(seat) {
      for (const [conversation, known] of [...watched]) {
        known.seats.delete(seat);
        unwatch(conversation, known);
      }
    },
  };
}
