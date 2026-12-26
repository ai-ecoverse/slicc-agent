import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { mountsIn } from '../dreams/copy.ts';
import { ancestors } from '../dreams/kernel.ts';
import type { KernelClient, KernelFs, KernelStat } from '../kernel/client.ts';
import type { KernelUser, UserClients } from '../kernel/users.ts';
import { createState, type State } from '../state.ts';
import { isGuest } from './account.ts';
import { ownedBy, stopPrograms } from './clean-up.ts';
import { absent } from './compare.ts';
import { type Possible, UNCONFIRMED } from './free.ts';

export const MOST_PROGRAMS = 64;
const EVERY_MS = 2_000;
const QUIET = 3;
const UNKNOWN = 15;

export const TOO_MANY = `More than ${MOST_PROGRAMS} programs of this guest were running at the same time, so SLICC ended all of them. Start fewer at once.`;

export interface CountingOptions {
  client: Pick<KernelClient, 'ps' | 'kill'>;
  userOf(seat: string): Promise<KernelUser | undefined>;
  tooMany(seat: string): void;
  quiet?(seat: string): void;
  everyMs?: number | undefined;
}

type Watched = { quiet: number; failed: number; timer?: ReturnType<typeof setTimeout> };

export function countingPrograms(options: CountingOptions) {
  const { client, userOf, tooMany, quiet: silent, everyMs = EVERY_MS } = options;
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
      if (one.quiet <= QUIET && one.failed <= UNKNOWN) return next(seat, one);
      watched.delete(seat);
      if (one.quiet > QUIET) silent?.(seat);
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

const SHM = '/dev/shm';
const GUESTS = 'slicc-guests';
const CLOSED = 'guests-closed';
const CLOSED_MS = 4_000;
const LONGEST_WHY = 500;

type Someone = Pick<KernelUser, 'uid' | 'gid' | 'groups'>;

function rightsOf({ uid, gid, mode = 0 }: KernelStat, user: Someone): number {
  if (uid === user.uid) return (mode >> 6) & 7;
  return [user.gid, ...user.groups].includes(gid as number) ? (mode >> 3) & 7 : mode & 7;
}

async function closedTo(fs: Pick<KernelFs, 'lstat'>, path: string, user: Someone) {
  for (const folder of [...ancestors(path), path]) {
    const stat = await fs.lstat(folder).catch((error: unknown) => absent(error, null));
    if (!stat || !(rightsOf(stat, user) & 1)) return true;
  }
  return false;
}

export async function memoryClosed(
  fs: Pick<KernelFs, 'lstat'>,
  mounts: string,
  user: Someone
): Promise<boolean> {
  const points = mountsIn(mounts).flatMap(({ type, point }) => (type === 'tmpfs' ? [point] : []));
  for (const path of new Set([SHM, ...points])) if (!(await closedTo(fs, path, user))) return false;
  return true;
}

export interface PossibleOptions {
  users: Pick<UserClients, 'users' | 'groups' | 'guests' | 'supports'>;
  fs: Pick<KernelFs, 'lstat'>;
  mounts(): Promise<string>;
  offline: string;
}

export function possibilities({ users, fs, mounts, offline }: PossibleOptions) {
  const general = createState<Possible>({ limited: false, closed: false, offline: false });
  const seats = createState<Readonly<Record<string, Possible>>>({});
  const has = (name: string) => users.supports(name).catch(() => false);
  const anyone = async (): Promise<Someone> => {
    const known = (await users.users.list()).find(({ name }) => isGuest(name));
    const group = (await users.groups.list()).find(({ name }) => name === GUESTS);
    return known ?? { uid: -1, gid: -1, groups: group ? [group.gid] : [] };
  };
  const shut = async (name: string | null): Promise<Pick<Possible, 'closed' | 'why'>> => {
    if (!(await has(CLOSED))) return { closed: false };
    if (name === null) return { closed: true };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), CLOSED_MS);
    });
    const said = await Promise.race([users.guests.closed(name), late]).catch(() => undefined);
    clearTimeout(timer);
    if (said?.closed === true) return { closed: true };
    const why = typeof said?.why === 'string' && said.why ? said.why.slice(0, LONGEST_WHY) : '';
    return { closed: false, why: why || UNCONFIRMED };
  };
  const look = async (name: string | null): Promise<Possible> => {
    const some = name === null ? await anyone() : undefined;
    const user = some ?? (await users.users.list()).find((one) => one.name === name);
    const quota = await has('user-quota');
    const counted = quota && (name === null || Boolean(await users.users.quota?.(name)));
    const limited = counted && user !== undefined && (await memoryClosed(fs, await mounts(), user));
    return { limited, ...(await shut(name)), offline: await has(offline) };
  };
  return {
    general: general as State<Possible>,
    seats: seats as State<Readonly<Record<string, Possible>>>,
    async inGeneral(): Promise<void> {
      general.replace(BACKGROUND_CONTEXT, await look(null));
    },
    async forSeat(seat: string, name: string): Promise<Possible> {
      const nothing = { limited: false, closed: false, why: UNCONFIRMED, offline: false };
      const found = await look(name).catch(() => nothing);
      if (JSON.stringify(seats.value[seat]) !== JSON.stringify(found))
        seats.replace(BACKGROUND_CONTEXT, { ...seats.value, [seat]: found });
      return found;
    },
  };
}
