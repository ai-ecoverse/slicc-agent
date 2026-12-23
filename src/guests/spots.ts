import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { Harness } from '@earendil-works/pi-durable';
import { absent, MAX_FOUND, type Source } from './compare.ts';
import { type CopyRecord, type GuestFolderRecord, LOST, Refusal } from './folder-types.ts';
import type { OwnerSide, Target } from './into.ts';
import { folded } from './names.ts';
import type { Opening } from './opening.ts';
import { type Plan, type Plans, storeOf } from './plans.ts';
import { DAY_MS } from './policy.ts';
import type { Base } from './rows.ts';
import { GuestsDoc, liveSeat, type SeatRecord, seatIn } from './seats.ts';

export const HALFWAY = '.slicc-copying';
const NAMED = 5;
const CUT = 'There are so many new files that not all of them are compared.';

export type Spot = { seat: SeatRecord; copy?: CopyRecord | undefined };

export const copyingOf = (
  { done, total, updating }: CopyRecord,
  note: string | undefined
): {
  state: 'copying' | 'updating';
  progress: { done: number; total: number };
  note?: string;
} => ({
  state: updating ? 'updating' : 'copying',
  progress: updating ? { ...updating } : { done, total },
  ...(note === undefined ? {} : { note }),
});

const complete = ({ done, total, failed, taken, updating }: CopyRecord): boolean =>
  done === total && [failed, taken, updating].every((one) => one === undefined);

export function baseOf({ files, links, gone, beside = [] }: Plan, copy: CopyRecord): Base {
  const { done, total, missed } = copy;
  const out = new Set(missed);
  const copied = files.slice(0, done).filter(({ path }) => !out.has(path));
  return {
    files: new Map(copied.map((file) => [file.path, file])),
    links: new Set(done < total ? [] : links.map(({ path }) => path)),
    gone,
    whole: gone !== undefined || complete(copy),
    beside: new Set(beside.map(({ path }) => path)),
  };
}

export const KEPT_MS = 7 * DAY_MS;

export const endedAt = (seat: SeatRecord, now: number): number | null =>
  liveSeat(seat, now) ? null : (seat.revoked ?? (seat.expiresAt as number));

export const dueAt = (from: number, since: number): number => Math.max(from, since) + KEPT_MS;

export const untilOf = (due: number, noticed: number | undefined): number =>
  Math.max(due, noticed === undefined ? 0 : noticed + DAY_MS);

export const stateOf = (copy: CopyRecord | undefined) =>
  copy?.failed === undefined ? 'ready' : 'failed';

export function noteOf(copy: CopyRecord | undefined, cut: boolean): string | undefined {
  const { failed, short, missed: first = [], late = [] } = copy ?? {};
  const missed = [...first, ...late];
  const stopped = failed ?? short;
  if (stopped !== undefined || !missed.length) return stopped ?? (cut ? CUT : undefined);
  const more = missed.length > NAMED ? ` and ${missed.length - NAMED} more` : '';
  return `Not copied, because they changed after the preview: ${missed.slice(0, NAMED).join(', ')}${more}.`;
}

export const walkOf = (own: readonly CopyRecord[], copied: number | undefined) => {
  if (copied !== undefined) return { listed: () => true, most: MAX_FOUND + 2 * copied };
  const copies = new Set(own.filter(({ stored }) => !stored).map(({ name }) => folded(name)));
  const listed = (name: string) =>
    !name.startsWith('.') && name !== 'tmp' && !copies.has(folded(name));
  return { listed, most: MAX_FOUND };
};

export const isFolder = async ({ fs, home }: Source): Promise<boolean> => {
  const real = await fs.realpath(home).catch((error: unknown) => absent(error, null));
  return real === home && (await fs.lstat(home)).isDirectory;
};

export interface SpotsOptions {
  harness: Pick<Harness, 'snapshot'>;
  accounts: Pick<Opening, 'files' | 'around' | 'rooted'>;
  owner: Pick<OwnerSide, 'picked'>;
  records: {
    of(seat: string, context: Context): Promise<GuestFolderRecord>;
    copies(context: Context): Promise<CopyRecord[]>;
  };
  plans: Pick<Plans, 'read'>;
  now(): number;
}

export function spotsOf({ harness, accounts, owner, records, plans, now }: SpotsOptions) {
  const seatsNow = async (context: Context) =>
    (await harness.snapshot(GuestsDoc, context))?.seats ?? {};
  const seated = async (id: string) => {
    const seat = seatIn(await seatsNow(BACKGROUND_CONTEXT), id);
    return liveSeat(seat, now()) ? seat : undefined;
  };
  const copies = () => records.copies(BACKGROUND_CONTEXT);
  const intoOf = async ({ seat, copy }: Spot, context: Context): Promise<string | null> =>
    copy?.path ?? (await records.of(seat.id, context)).into;
  const picked = async (spot: Spot, context: Context): Promise<Target | null> => {
    const into = await intoOf(spot, context);
    return into ? owner.picked(into, spot.seat, await accounts.around(context)) : null;
  };
  const sourceOf = async ({ seat, copy }: Spot, context: Context) => {
    if (copy?.stored) {
      const kept = await accounts.rooted(seat);
      return kept && { ...kept, home: storeOf(copy.id) };
    }
    const source = await accounts.files(seat, context);
    if (!source || 'why' in source || !copy) return source;
    return { ...source, home: `${source.home}/${copy.name}` };
  };
  const known = async (copy: CopyRecord | undefined): Promise<Base | undefined> => {
    if (!copy) return undefined;
    const plan = await plans.read(copy.id);
    if (!plan) throw new Refusal(LOST);
    return baseOf(plan, copy);
  };
  return { seatsNow, seated, copies, intoOf, picked, sourceOf, known };
}

export type Spots = ReturnType<typeof spotsOf>;
