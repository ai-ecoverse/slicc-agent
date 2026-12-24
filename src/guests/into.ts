import type { Context } from '@earendil-works/chord/context';
import type { Agents } from '../agents.ts';
import { PATH } from '../changes/repo.ts';
import type { Trust } from '../files/trust.ts';
import type { Activity } from '../kernel/activity.ts';
import type { KernelClient } from '../kernel/client.ts';
import { SliccKernelEnv } from '../kernel/env.ts';
import type { TaggedExecOptions } from '../kernel/exec.ts';
import { dirname, resolve } from '../kernel/paths.ts';
import { CLEAN_TAG } from '../kernel/sightings.ts';
import {
  type Around,
  absent,
  codeOf,
  landing,
  openToOthers,
  type Read,
  readOwners,
  realTo,
} from './compare.ts';
import { equal, GONE, Refusal, type Seen, THEIRS } from './folder-types.ts';
import {
  INSIDE,
  inodeOf,
  isEmpty,
  linkedBelow,
  NOT_LINKED,
  type Origin,
  sameFolder,
  sourceOf,
  stillLinked,
} from './links.ts';
import { NOWHERE, placeProblem } from './names.ts';
import type { SeatRecord } from './seats.ts';
import { cleanTag } from './tags.ts';

const NAMED =
  'A folder has this name, a name there differs only in upper and lower case, or a link is on the way.';
const NOT_FOLDER = 'There is a file with this name. Pick a folder.';
const LOOSE = 'Others can change this folder or one above it. Pick another one.';
const NO_ROOM =
  'There is no room left on the computer this folder is on, so your file is as it was. Make room there, then try again.';
const RIGHTS = "Its rights couldn't be set.";

export type Target = {
  client: KernelClient;
  into: string;
  source: string | null;
  inode?: number | null | undefined;
  home: string;
};

export type Landing = {
  into: string | null;
  seen: Seen;
  seat: Seat;
  origin: Origin;
  around: Around;
};

export type Near = () => Promise<Around>;

type Seat = Pick<SeatRecord, 'agentId'>;

export interface OwnerSideOptions {
  agents: Pick<Agents, 'state'>;
  clientOf(cone: string): Promise<KernelClient>;
  trust: Pick<Trust, 'writing'>;
  activity?: Pick<Activity, 'wrote'>;
}

const executableAs = (mode: number, executable: boolean): number => {
  const plain = mode & 0o666;
  return executable ? plain | ((plain & 0o444) >> 2) : plain;
};

export function ownerSide({ agents, clientOf, trust, activity }: OwnerSideOptions) {
  const cones = (): Set<string> => {
    const { cones, frozen } = agents.state();
    return new Set([...Object.keys(cones), ...Object.values(frozen ?? {}).map(({ cone }) => cone)]);
  };
  const coneOf = (path: string, { agentId }: Seat): string => {
    const [top, name = ''] = path.split('/').filter(Boolean);
    if (top === 'home' && cones().has(name)) return name;
    return cones().has(agentId) ? agentId : agents.state().active;
  };
  const target = async (path: string, seat: Seat, around: Around): Promise<Target> => {
    const cone = coneOf(path, seat);
    const client = await clientOf(cone);
    const homes = new Set([...cones()].map((cone) => `/home/${cone}`));
    const { mounts } = around;
    if (isEmpty(path, mounts)) throw new Refusal(NOT_LINKED);
    const into = await realTo(client.fs, path);
    if (into === null) throw new Refusal(NOWHERE);
    const why = placeProblem(into, homes);
    if (why) throw new Refusal(why);
    if (isEmpty(into, mounts)) throw new Refusal(NOT_LINKED);
    if (linkedBelow(into, mounts)) throw new Refusal(INSIDE);
    const there = await client.fs.lstat(into).catch((error: unknown) => absent(error, null));
    if (there && !there.isDirectory) throw new Refusal(NOT_FOLDER);
    if (await openToOthers(client.fs, into, around)) throw new Refusal(LOOSE);
    const source = sourceOf(into, mounts);
    return {
      client,
      into,
      source,
      inode: there ? inodeOf(there) : undefined,
      home: `/home/${cone}`,
    };
  };
  const picked = async (
    into: string,
    seat: Seat,
    around: Around,
    origin: Origin
  ): Promise<Target> => {
    stillLinked(into, origin, around.mounts);
    const found = await target(into, seat, around);
    if (found.into !== into)
      throw new Refusal(`This folder leads somewhere else now. ${origin.then}`);
    await sameFolder(found, origin);
    return found;
  };
  const checked = async (to: Target, seen: Seen, around: Around): Promise<Read | null> => {
    const { fs } = to.client;
    const dir = dirname(seen.to);
    const spot = await landing(fs, to.into)(seen.path);
    if (spot === 'clash' || (await realTo(fs, dir)) !== dir) throw new Refusal(NAMED);
    if (await openToOthers(fs, dir, around)) throw new Refusal(LOOSE);
    const theirs = spot === 'file' ? await readOwners(fs, seen.to) : null;
    if (!equal(theirs, seen.was)) throw new Refusal(THEIRS);
    return theirs;
  };
  const ran = async ({ client }: Target, command: string[], context: Context) => {
    const env = new SliccKernelEnv(client, { cwd: '/' });
    const options: TaggedExecOptions = { env: { PATH }, tag: cleanTag() };
    const ended = await env.exec(command, options, context);
    return ended.ok && ended.value.exitCode === 0;
  };
  const setRights = async (to: Target, made: string, wanted: number, context: Context) => {
    if (((await to.client.fs.lstat(made)).mode ?? 0) % 0o10000 === wanted) return;
    const set = await ran(to, ['chmod', wanted.toString(8), '--', made], context);
    if (!set && to.source === null) throw new Refusal(RIGHTS);
  };
  const started = async (to: Target, made: string, context: Context): Promise<string> => {
    if (to.source === null) return made;
    const script = 'umask 077 && set -C && : > "$1"';
    if (!(await ran(to, ['bash', '-c', script, 'bash', made], context))) throw new Refusal(RIGHTS);
    return dirname(made);
  };
  const landed = async ({ into, seen, seat, origin, around }: Landing, near: Near) => {
    if (!into || `${into}/${seen.path}` !== seen.to) throw new Refusal(GONE);
    const to = await picked(into, seat, around, origin);
    const theirs = await checked(to, seen, around);
    stillLinked(into, origin, (await near()).mounts);
    return { to, theirs };
  };
  return {
    picked,
    async remove(from: Landing, near: Near): Promise<void> {
      const { to } = await landed(from, near);
      activity?.wrote(from.seen.to);
      await to.client.fs.rm(from.seen.to);
    },
    async homeOf(seat: Seat): Promise<Pick<Target, 'client' | 'home'>> {
      const cone = coneOf('', seat);
      return { client: await clientOf(cone), home: `/home/${cone}` };
    },
    async place(path: string, seat: Seat, around: Around): Promise<Target> {
      const full = path.trim().replace(/^~(?=\/|$)/, `/home/${coneOf('', seat)}`);
      if (!full.startsWith('/')) throw new Refusal(NOWHERE);
      return target(resolve('/', full), seat, around);
    },
    async put(bytes: Uint8Array, given: Landing, near: Near, context: Context): Promise<void> {
      const { seen } = given;
      const { to, theirs } = await landed(given, near);
      const { fs } = to.client;
      const made = `${dirname(seen.to)}/.slicc-${crypto.randomUUID()}`;
      await fs.mkdir(dirname(made));
      activity?.wrote(made);
      const write = async () => {
        await landed({ ...given, origin: { ...given.origin, files: [] } }, near);
        context.abortSignal?.throwIfAborted();
        await fs.rename(made, seen.to);
      };
      try {
        const like = await started(to, made, context);
        await fs.writeFile(made, bytes);
        const mode = theirs?.mode ?? (await fs.lstat(like)).mode ?? 0;
        await setRights(to, made, executableAs(mode, seen.executable), context);
        await trust.writing(seen.to, bytes, CLEAN_TAG, write, true);
      } catch (error) {
        await fs.rm(made, { force: true }).catch(() => undefined);
        const there = to.source !== null && codeOf(error) === 'ENOSPC';
        throw there ? new Refusal(NO_ROOM) : error;
      }
    },
  };
}

export type OwnerSide = ReturnType<typeof ownerSide>;
