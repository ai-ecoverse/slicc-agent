import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { Harness } from '@earendil-works/pi-durable';
import { absent, MAX_FOUND, type Source } from './compare.ts';
import { LOST } from './copying.ts';
import { type CopyRecord, type GuestFolderRecord, Refusal } from './folder-types.ts';
import type { OwnerSide, Target } from './into.ts';
import { folded } from './names.ts';
import type { Opening } from './opening.ts';
import type { Plan, Plans } from './plans.ts';
import type { Base } from './rows.ts';
import { GuestsDoc, liveSeat, type SeatRecord, seatIn } from './seats.ts';

const NAMED = 5;
const CUT = 'There are so many new files that not all of them are compared.';

export type Spot = { seat: SeatRecord; copy?: CopyRecord | undefined };

export const copyingOf = (
  { done, total }: CopyRecord,
  note: string | undefined
): { state: 'copying'; progress: { done: number; total: number }; note?: string; changes: [] } => ({
  state: 'copying',
  progress: { done, total },
  ...(note === undefined ? {} : { note }),
  changes: [],
});

function baseOf({ files, links }: Plan, { done, total, missed }: CopyRecord): Base {
  const out = new Set(missed);
  const copied = files.slice(0, done).filter(({ path }) => !out.has(path));
  return {
    files: new Map(copied.map((file) => [file.path, file])),
    links: new Set(done < total ? [] : links.map(({ path }) => path)),
  };
}

export const stateOf = (copy: CopyRecord | undefined) =>
  copy?.failed === undefined ? 'ready' : 'failed';

export function noteOf(copy: CopyRecord | undefined, cut: boolean): string | undefined {
  const { failed, missed = [] } = copy ?? {};
  if (failed !== undefined || !missed.length) return failed ?? (cut ? CUT : undefined);
  const more = missed.length > NAMED ? ` and ${missed.length - NAMED} more` : '';
  return `Not copied, because they changed after the preview: ${missed.slice(0, NAMED).join(', ')}${more}.`;
}

export const walkOf = (own: readonly CopyRecord[], copied: number | undefined) => {
  if (copied !== undefined) return { listed: () => true, most: MAX_FOUND + 2 * copied };
  const copies = new Set(own.map(({ name }) => folded(name)));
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
  accounts: Pick<Opening, 'files' | 'around'>;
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
