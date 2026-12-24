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

export function countingPrograms(options: CountingOptions) {
  const { client, userOf, tooMany, everyMs = EVERY_MS } = options;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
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
  const next = (seat: string, quiet: number, failed: number) => {
    const timer = setTimeout(async () => {
      const running = await count(seat).catch((error: Error) =>
        error.name === 'KernelGoneError' ? 0 : null
      );
      if (timers.get(seat) !== timer) return;
      timers.delete(seat);
      if (running === null ? failed >= UNKNOWN : !running && quiet >= QUIET) return;
      next(seat, running === 0 ? quiet + 1 : 0, running === null ? failed + 1 : 0);
    }, everyMs);
    timers.set(seat, timer);
  };
  return {
    watch(seat: string) {
      clearTimeout(timers.get(seat));
      next(seat, 0, 0);
    },
    leave(seat: string) {
      clearTimeout(timers.get(seat));
      timers.delete(seat);
    },
  };
}
