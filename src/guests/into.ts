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
  landing,
  openToOthers,
  type Read,
  readOwners,
  realTo,
} from './compare.ts';
import { isLinked } from './files.ts';
import { equal, GONE, Refusal, type Seen, THEIRS } from './folder-types.ts';
import { NOWHERE, placeProblem } from './names.ts';
import type { SeatRecord } from './seats.ts';
import { cleanTag } from './tags.ts';

const NAMED =
  'A folder has this name, a name there differs only in upper and lower case, or a link is on the way.';
const NOT_FOLDER = 'There is a file with this name. Pick a folder.';
const LOOSE = 'Others can change this folder or one above it. Pick another one.';
const MOVED = 'The folder you picked leads somewhere else now. Pick it again.';
const RIGHTS = "Its rights couldn't be set.";

export type Target = { client: KernelClient; into: string; mounted: boolean; home: string };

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
    const into = await realTo(client.fs, path);
    if (into === null) throw new Refusal(NOWHERE);
    const why = placeProblem(into, homes);
    if (why) throw new Refusal(why);
    const there = await client.fs.lstat(into).catch((error: unknown) => absent(error, null));
    if (there && !there.isDirectory) throw new Refusal(NOT_FOLDER);
    if (await openToOthers(client.fs, into, around)) throw new Refusal(LOOSE);
    return { client, into, mounted: isLinked(into, around.mounts), home: `/home/${cone}` };
  };
  const picked = async (into: string, seat: Seat, around: Around): Promise<Target> => {
    const found = await target(into, seat, around);
    if (found.into !== into) throw new Refusal(MOVED);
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
  const setRights = async (to: Target, made: string, wanted: number, context: Context) => {
    if (((await to.client.fs.lstat(made)).mode ?? 0) % 0o10000 === wanted) return;
    const env = new SliccKernelEnv(to.client, { cwd: '/' });
    const command = ['chmod', wanted.toString(8), '--', made];
    const options: TaggedExecOptions = { env: { PATH }, tag: cleanTag() };
    const ran = await env.exec(command, options, context);
    if (!(ran.ok && ran.value.exitCode === 0) && !to.mounted) throw new Refusal(RIGHTS);
  };
  const landed = async (
    { into, seen, seat }: { into: string | null; seen: Seen; seat: Seat },
    around: Around
  ) => {
    if (!into || `${into}/${seen.path}` !== seen.to) throw new Refusal(GONE);
    const to = await picked(into, seat, around);
    return { to, theirs: await checked(to, seen, around) };
  };
  return {
    picked,
    async remove(
      from: { into: string | null; seen: Seen; seat: Seat },
      around: Around
    ): Promise<void> {
      const { to } = await landed(from, around);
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
    async put(
      bytes: Uint8Array,
      { into, seen, seat }: { into: string | null; seen: Seen; seat: Seat },
      around: Around,
      context: Context
    ): Promise<void> {
      const { to, theirs } = await landed({ into, seen, seat }, around);
      const { fs } = to.client;
      const made = `${dirname(seen.to)}/.slicc-${crypto.randomUUID()}`;
      await fs.mkdir(dirname(made));
      activity?.wrote(made);
      const write = async () => {
        await landed({ into, seen, seat }, around);
        context.abortSignal?.throwIfAborted();
        await fs.rename(made, seen.to);
      };
      try {
        await fs.writeFile(made, bytes);
        const mode = theirs?.mode ?? (await fs.lstat(made)).mode ?? 0;
        await setRights(to, made, executableAs(mode, seen.executable), context);
        await trust.writing(seen.to, bytes, CLEAN_TAG, write, true);
      } catch (error) {
        await fs.rm(made, { force: true }).catch(() => undefined);
        throw error;
      }
    },
  };
}

export type OwnerSide = ReturnType<typeof ownerSide>;
