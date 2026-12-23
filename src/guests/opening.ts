import type { Context } from '@earendil-works/chord/context';
import type { Activity } from '../kernel/activity.ts';
import type { KernelFs } from '../kernel/client.ts';
import type { KernelUser, UserClients } from '../kernel/users.ts';
import { accountNamed, accountOf, isGuest } from './account.ts';
import type { Around, Source } from './compare.ts';
import type { SeatRecord } from './seats.ts';

const STILL_THERE =
  "Programs of this guest haven't ended yet, so its files can't be opened. Reload SLICC to end them.";

type Seat = Pick<SeatRecord, 'id' | 'agentId' | 'expiresAt'>;

export interface Opening {
  files(seat: Seat, context: Context): Promise<Source | { why: string } | null>;
  around(context: Context): Promise<Around>;
  noticing(activity: Activity): Activity;
  onWork(listener: () => void): () => void;
  quieted(users: readonly Pick<KernelUser, 'name'>[]): void;
}

export interface OpeningOptions {
  active: boolean;
  root: KernelFs;
  users: Pick<UserClients, 'users'>;
  mounts(context: Context): Promise<string>;
  ended(seat: Seat, key: string): boolean;
  work(seat: Seat, context: Context): Promise<KernelFs>;
  why(seat: Seat, error: unknown, context: Context): string;
}

export function openingOf(options: OpeningOptions): Opening {
  const { active, root, mounts, ended, work, why } = options;
  const quiet = new Set<string>();
  const listeners = new Set<() => void>();
  const worked = () => {
    for (const listener of [...listeners]) listener();
  };
  const guests = async () => (await options.users.users.list()).filter(({ name }) => isGuest(name));
  return {
    async files(seat, context) {
      if (!active) return null;
      const { key, home, user } = await accountOf(seat.id);
      const known = (await guests()).find(({ name }) => name === user);
      if (!known) return null;
      const from = { home, uid: known.uid };
      if (quiet.has(key)) return { ...from, fs: root };
      if (ended(seat, key)) return { why: STILL_THERE };
      return work(seat, context).then(
        (fs) => ({ ...from, fs }),
        (error: unknown) => ({ why: why(seat, error, context) })
      );
    },
    around: async (context) => ({ mounts: await mounts(context), guests: await guests() }),
    noticing: (activity) => ({
      agentMade: (path) => activity.agentMade(path),
      wrote(path) {
        activity.wrote(path);
        worked();
      },
      began() {
        const done = activity.began();
        return () => {
          done();
          worked();
        };
      },
    }),
    onWork(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    quieted(users) {
      for (const { name } of users) quiet.add(accountNamed(name).key);
      worked();
    },
  };
}
