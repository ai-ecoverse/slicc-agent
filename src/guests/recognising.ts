import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { mountOf } from '../dreams/copy.ts';
import { shaOf } from '../files/digest.ts';
import { textHash } from '../memory/origin.ts';
import { awayAs, each, isGone } from './compare.ts';
import { type CopyRecord, LOST, Refusal } from './folder-types.ts';
import type { OwnerSide, Target } from './into.ts';
import { type Origin, originAt } from './links.ts';
import { listed } from './listing.ts';
import type { Opening } from './opening.ts';
import { ownersFiles } from './owners.ts';
import { nextOf, type Plans } from './plans.ts';
import { acceptedAs, type Base, type Copied, takenAs } from './rows.ts';
import type { SeatRecord } from './seats.ts';

const CHECKING = 'SLICC is checking whether this is the folder this copy was made from.';
const AGAIN_MS = 60_000;

const NOT_YET = "This folder can't be read right now. Try again in a moment.";

export interface RecognisingOptions {
  owner: Pick<OwnerSide, 'picked'>;
  accounts: Pick<Opening, 'around'>;
  plans: Pick<Plans, 'read'>;
  change(id: string, change: (copy: CopyRecord) => void): Promise<void>;
  checked(): void;
  now(): number;
}

export interface Recogniser {
  recognise(
    copy: CopyRecord,
    seat: Pick<SeatRecord, 'agentId'>,
    waiting: boolean
  ): Promise<CopyRecord>;
  moved(copy: CopyRecord, files: Base['files'], waiting: boolean): NonNullable<Origin['moved']>;
}

async function isElsewhere(
  { client, into, home }: Target,
  files: Base['files'],
  there: readonly string[],
  missing: readonly string[]
): Promise<boolean> {
  const sized = (paths: readonly string[]) =>
    paths.map((path) => files.get(path) as Copied).filter(({ size }) => size > 0);
  const lost = sized(missing);
  const total = sized(there).length + lost.length;
  let found = total - lost.length;
  let unread = 0;
  const sizes = new Set(lost.map(({ size }) => size));
  const wanted = new Map(
    [...Map.groupBy(lost, ({ sha }) => sha)].map(([sha, all]) => [sha, all.length])
  );
  const listing = await listed(client, into, home, BACKGROUND_CONTEXT).catch((error: unknown) => {
    if (error instanceof Refusal) return null;
    throw error;
  });
  const theirs = ownersFiles(client.fs, into);
  const known = new Set(there);
  const paths = (listing?.files ?? []).filter((path) => !known.has(path));
  await each(paths, async (path) => {
    if (2 * found > total) return;
    try {
      const seen = await theirs.lstat(path);
      const bytes = 'stat' in seen && sizes.has(seen.stat.size) ? await theirs.read(path) : null;
      const sha = bytes && (await shaOf(bytes));
      const left = (sha && wanted.get(sha)) || 0;
      if (!sha || !left) return;
      wanted.set(sha, left - 1);
      found += 1;
    } catch (error) {
      if (!isGone(error)) unread += 1;
    }
  });
  if (2 * found > total) return true;
  if (2 * (found + unread) > total) throw new Refusal(NOT_YET);
  return false;
}

export function recognising(options: RecognisingOptions): Recogniser {
  const { owner, accounts, plans, change, checked, now } = options;
  const results = new Map<string, { same: boolean; at: number }>();
  const failed = new Map<string, { at: number; error: unknown }>();
  const going = new Map<string, Promise<boolean>>();

  const isSame = async (copy: CopyRecord, to: Target) => {
    const plan = await plans.read(copy.id);
    if (!plan) throw new Refusal(LOST);
    const next = copy.updating ? await plans.read(nextOf(copy.id)) : null;
    const newer = new Map(next?.files.map(({ path, sha }) => [path, sha]));
    const settled = new Set(copy.settled);
    const missed = new Set(copy.missed);
    const files = plan.files.filter(
      ({ path, size, gone }) => size > 0 && !gone && !missed.has(path)
    );
    const theirs = ownersFiles(to.client.fs, to.into);
    let of = files.length;
    let same = 0;
    let unread = 0;
    await each(files, async ({ path, sha }) => {
      if (2 * same > files.length) return;
      try {
        const bytes = await theirs.read(path).catch((error: unknown) => awayAs(error, null));
        if (bytes) {
          const found = await shaOf(bytes);
          const taken = acceptedAs(path, { sha: found, executable: false });
          if (found === sha || found === newer.get(path) || settled.has(await taken)) same += 1;
        } else if (settled.has(await takenAs(path, null))) of -= 1;
      } catch {
        unread += 1;
      }
    });
    if (2 * same > of) return true;
    if (2 * (same + unread) > of) throw new Refusal(NOT_YET);
    return false;
  };

  const once = async (key: string, work: () => Promise<boolean>, waiting: boolean) => {
    const fresh = (at: number) => now() - at < AGAIN_MS;
    const known = results.get(key);
    if (known && (known.same || !waiting || fresh(known.at))) return known.same;
    const last = failed.get(key);
    if (!waiting && last && fresh(last.at)) throw last.error;
    const start = () => {
      const started = work()
        .then(
          (same) => {
            results.set(key, { same, at: now() });
            return same;
          },
          (error: unknown) => {
            failed.set(key, { at: now(), error });
            throw error;
          }
        )
        .finally(() => {
          going.delete(key);
          checked();
        });
      going.set(key, started);
      return started;
    };
    const checking = going.get(key) ?? start();
    if (waiting) return checking;
    checking.catch(() => undefined);
    throw new Refusal(CHECKING);
  };

  return {
    async recognise(copy, seat, waiting) {
      const around = await accounts.around(BACKGROUND_CONTEXT);
      const mount = mountOf(copy.path, around.mounts);
      if (!mount || mount.empty) return copy;
      const { source } = mount;
      const to = await owner.picked(copy.path, seat, around, originAt(source, ''));
      const { inode } = to;
      if (inode === undefined || (source === copy.source && inode === copy.inode)) return copy;
      const work = async () => {
        const same = await isSame(copy, to);
        if (same)
          await change(copy.id, (kept) => {
            Object.assign(kept, { source, inode });
          });
        return same;
      };
      return (await once(`${copy.id} ${source} ${inode}`, work, waiting))
        ? { ...copy, source, inode }
        : copy;
    },
    moved: (copy, files, waiting) => async (to, there, missing) => {
      const state = await textHash(JSON.stringify([...missing].sort()));
      const work = () => isElsewhere(to, files, there, missing);
      return once(`${copy.id} ${copy.source} ${state}`, work, waiting);
    },
  };
}
