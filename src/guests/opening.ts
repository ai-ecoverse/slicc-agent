import type { Context } from '@earendil-works/chord/context';
import type { Activity } from '../kernel/activity.ts';
import type { KernelClient } from '../kernel/client.ts';
import type { KernelUser, UserClients } from '../kernel/users.ts';
import { accountNamed, accountOf, isGuest } from './account.ts';
import { within } from './clean-up.ts';
import { LEFT_OPEN } from './closing.ts';
import type { Around, Source } from './compare.ts';
import type { SeatRecord } from './seats.ts';

const ROOM_MS = 5000;
const STILL_THERE =
  "Programs of this guest haven't ended yet, so its files can't be opened. Reload SLICC to end them.";

type Seat = Pick<SeatRecord, 'id' | 'agentId' | 'expiresAt'>;

export type Opened = Source & { client: KernelClient; kept: boolean };

export interface Opening {
  files(seat: Seat, context: Context, making?: boolean): Promise<Opened | { why: string } | null>;
  rooted(seat: Pick<Seat, 'id'>): Promise<Opened | null>;
  kept(seat: Pick<Seat, 'id'>): Promise<Opened | { why: string } | null>;
  quiet(seat: Pick<Seat, 'id'>): Promise<boolean>;
  room(seat: Pick<Seat, 'id'>, context: Context): Promise<number | undefined>;
  around(context: Context): Promise<Around>;
  noticing(activity: Activity): Activity;
  onWork(listener: () => void): () => void;
  quieted(users: readonly Pick<KernelUser, 'name'>[]): void;
}

export interface OpeningOptions {
  active: boolean;
  root: KernelClient;
  users: Pick<UserClients, 'users' | 'supports'>;
  mounts(context: Context): Promise<string>;
  close(home: string, key: string): Promise<unknown>;
  ended(seat: Seat, key: string): boolean;
  work(seat: Seat, context: Context): Promise<KernelClient>;
  why(seat: Seat, error: unknown, context: Context): string;
}

export function openingOf(options: OpeningOptions): Opening {
  const { active, root, mounts, close, ended, work, why } = options;
  const quiet = new Set<string>();
  const closing = new Map<string, Promise<unknown>>();
  const listeners = new Set<() => void>();
  const worked = () => {
    for (const listener of [...listeners]) listener();
  };
  const guests = async () => (await options.users.users.list()).filter(({ name }) => isGuest(name));
  const found = async (user: string) => (await guests()).find(({ name }) => name === user);
  const rooted = async ({ id }: Pick<Seat, 'id'>): Promise<Opened | null> => {
    const { user } = await accountOf(id);
    const known = await found(user);
    if (!known) return null;
    return { client: root, fs: root.fs, home: known.home, uid: known.uid, kept: true };
  };
  const kept = async (seat: Pick<Seat, 'id'>): Promise<Opened | { why: string } | null> => {
    const { key } = await accountOf(seat.id);
    const opened = await rooted(seat);
    if (!opened) return null;
    const known = closing.get(key) ?? close(opened.home, key);
    closing.set(key, known);
    return known.then(
      () => opened,
      () => {
        if (closing.get(key) === known) closing.delete(key);
        return { why: LEFT_OPEN };
      }
    );
  };
  const use = async (user: string) => {
    if (!(await options.users.supports('user-quota'))) return null;
    return options.users.users.quota?.(user);
  };
  return {
    rooted,
    kept,
    async room({ id }, context) {
      const { user } = await accountOf(id);
      const room = await within(ROOM_MS, context, () => use(user)).catch(() => null);
      return room ? Math.max(0, room.limit - room.used) : undefined;
    },
    quiet: async ({ id }) => quiet.has((await accountOf(id)).key),
    async files(seat, context, making = false) {
      if (!active) return null;
      const { key, user } = await accountOf(seat.id);
      const known = await found(user);
      if (!known && !making) return null;
      if (quiet.has(key)) return kept(seat);
      if (ended(seat, key)) return { why: STILL_THERE };
      return work(seat, context).then(
        async (client): Promise<Opened> => {
          const { home, uid } = known ?? ((await found(user)) as KernelUser);
          return { client, fs: client.fs, home, uid, kept: false };
        },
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
