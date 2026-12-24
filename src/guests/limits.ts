import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { KernelClient } from '../kernel/client.ts';
import type { KernelUser } from '../kernel/users.ts';
import { ownedBy, stopPrograms } from './clean-up.ts';

export const MOST_PROGRAMS = 64;
const EVERY_MS = 2_000;
const QUIET = 3;
const UNKNOWN = 15;

export const TOO_MANY = `More than ${MOST_PROGRAMS} programs of this guest were running at the same time, so SLICC ended all of them. Start fewer at once.`;

export interface CountingOptions {
  client: Pick<KernelClient, 'ps' | 'kill'>;
  userOf(seat: string): Promise<KernelUser | undefined>;
  tooMany(seat: string): void;
  everyMs?: number | undefined;
}

type Watched = { quiet: number; failed: number; timer?: ReturnType<typeof setTimeout> };

export function countingPrograms(options: CountingOptions) {
  const { client, userOf, tooMany, everyMs = EVERY_MS } = options;
  const watched = new Map<string, Watched>();
  const count = async (seat: string): Promise<number> => {
    const table = (await client.ps?.()) ?? [];
    const user = await userOf(seat);
    if (!user) return 0;
    const theirs = ownedBy([user]);
    const running = table.filter((row) => row.state !== 'Z' && theirs(row)).length;
    if (running <= MOST_PROGRAMS) return running;
    tooMany(seat);
    await stopPrograms(client, theirs, BACKGROUND_CONTEXT);
    return running;
  };
  const next = (seat: string, one: Watched) => {
    one.timer = setTimeout(async () => {
      const running = await count(seat).catch((error: Error) =>
        error.name === 'KernelGoneError' ? 0 : null
      );
      if (watched.get(seat) !== one) return;
      one.quiet = running === 0 ? one.quiet + 1 : 0;
      one.failed = running === null ? one.failed + 1 : 0;
      if (one.quiet > QUIET || one.failed > UNKNOWN) watched.delete(seat);
      else next(seat, one);
    }, everyMs);
  };
  return {
    watch(seat: string) {
      const one = watched.get(seat);
      if (one) {
        one.quiet = 0;
        return;
      }
      const made = { quiet: 0, failed: 0 };
      watched.set(seat, made);
      next(seat, made);
    },
    leave(seat: string) {
      clearTimeout(watched.get(seat)?.timer);
      watched.delete(seat);
    },
  };
}
