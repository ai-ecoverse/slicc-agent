import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { mountOf } from '../dreams/copy.ts';
import { shaOf } from '../files/digest.ts';
import { awayAs, each } from './compare.ts';
import { type CopyRecord, LOST, Refusal } from './folder-types.ts';
import type { OwnerSide } from './into.ts';
import { originAt } from './links.ts';
import type { Opening } from './opening.ts';
import { ownersFiles } from './owners.ts';
import { nextOf, type Plans } from './plans.ts';
import { acceptedAs, takenAs } from './rows.ts';
import type { SeatRecord } from './seats.ts';

const CHECKING =
  'This folder was linked again. SLICC is checking whether it is the one this copy was made from.';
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

export type Recognise = (
  copy: CopyRecord,
  seat: Pick<SeatRecord, 'agentId'>,
  waiting: boolean
) => Promise<CopyRecord>;

export function recognising(options: RecognisingOptions): Recognise {
  const { owner, accounts, plans, change, checked, now } = options;
  const results = new Map<string, boolean>();
  const failed = new Map<string, { at: number; error: unknown }>();
  const going = new Map<string, Promise<boolean>>();

  const isSame = async (copy: CopyRecord, seat: Pick<SeatRecord, 'agentId'>, source: string) => {
    const plan = await plans.read(copy.id);
    if (!plan) throw new Refusal(LOST);
    const next = copy.updating ? await plans.read(nextOf(copy.id)) : null;
    const newer = new Map(next?.files.map(({ path, sha }) => [path, sha]));
    const settled = new Set(copy.settled);
    const missed = new Set(copy.missed);
    const files = plan.files.filter(
      ({ path, size, gone }) => size > 0 && !gone && !missed.has(path)
    );
    const around = await accounts.around(BACKGROUND_CONTEXT);
    const to = await owner.picked(copy.path, seat, around, originAt(source, ''));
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

  return async (copy, seat, waiting) => {
    const { mounts } = await accounts.around(BACKGROUND_CONTEXT);
    const mount = mountOf(copy.path, mounts);
    if (!mount || mount.empty || mount.source === copy.source) return copy;
    const { source } = mount;
    const key = `${copy.id} ${source}`;
    const answer = (same: boolean) => (same ? { ...copy, source } : copy);
    const known = results.get(key);
    if (known !== undefined) return answer(known);
    const last = failed.get(key);
    if (!waiting && last && now() - last.at < AGAIN_MS) throw last.error;
    const work = async () => {
      const same = await isSame(copy, seat, source);
      if (same)
        await change(copy.id, (kept) => {
          kept.source = source;
        });
      results.set(key, same);
      return same;
    };
    const start = () => {
      const started = work()
        .catch((error: unknown) => {
          failed.set(key, { at: now(), error });
          throw error;
        })
        .finally(() => {
          going.delete(key);
          checked();
        });
      going.set(key, started);
      return started;
    };
    const checking = going.get(key) ?? start();
    if (waiting) return answer(await checking);
    checking.catch(() => undefined);
    throw new Refusal(CHECKING);
  };
}
