import type { Context } from '@earendil-works/chord/context';
import { within } from '../dreams/paths.ts';
import { basename } from '../kernel/paths.ts';
import { chunked, type Entry, sizeOf } from './checking.ts';
import { type CopyRecord, Refusal } from './folder-types.ts';
import { stillLinked } from './links.ts';
import { folded } from './names.ts';
import type { Opened, Opening } from './opening.ts';
import { type Approved, nextOf, type Plans } from './plans.ts';
import {
  LOOK_AGAIN,
  type Previewed,
  type PreviewsOptions,
  spaceFor,
  unlocked,
} from './previews.ts';
import type { Base } from './rows.ts';
import type { SeatRecord } from './seats.ts';

const OLD = 'This preview is too old. Look at the folder again.';
const NOTHING = 'There is nothing to copy. Choose at least one file.';
const OTHER = 'This preview was made for another guest. Look at the folder again.';
const ENDED = "This guest's seat has ended.";
const SMALLER = 'Take back another copy of this guest, or pick a smaller folder.';
const OTHERS = 'Take back another copy of this guest first.';
const HAS_IT =
  'This guest already has a copy of this folder, of one inside it or of one around it.';

export interface AddingOptions {
  find(preview: string): Previewed | undefined;
  accounts: Pick<Opening, 'files' | 'around' | 'room'>;
  plans: Pick<Plans, 'write'>;
  copies(context: Context): Promise<CopyRecord[]>;
  record(copy: CopyRecord): Promise<unknown>;
  seated(id: string): Promise<SeatRecord | undefined>;
  floor?: PreviewsOptions['floor'];
  free?: PreviewsOptions['free'];
}

async function freeName({ fs, home }: Opened, wanted: string, taken: readonly string[]) {
  const names = new Set([...(await fs.readdir(home)), ...taken, 'tmp'].map(folded));
  let name = wanted;
  for (let n = 2; names.has(folded(name)); n++) name = `${wanted}-${n}`;
  return name;
}

function chosenIn(
  seen: Previewed | undefined,
  copy: string | undefined,
  secrets: readonly string[]
): { seen: Previewed; files: Approved[] } {
  const chosen = [...new Set(secrets)].map((handle) => seen?.secrets.get(handle));
  if (!seen || seen.copy !== copy || chosen.includes(undefined)) throw new Refusal(OLD);
  const more = chosen.map((file) => ({ ...(file as Approved), secret: true as const }));
  const files = [...seen.files, ...more].sort((a, b) => (a.path < b.path ? -1 : 1));
  return { seen, files };
}

export type Chosen = { preview: string; secrets?: readonly string[] };

const megabytes = (bytes: number): string => Math.ceil(bytes / 2 ** 20).toLocaleString('en-US');

async function opened(
  { files, room }: Pick<AddingOptions['accounts'], 'files' | 'room'>,
  seat: SeatRecord,
  { needed, then }: { needed: number; then: string },
  context: Context
): Promise<Opened> {
  const to = await files(seat, context, true);
  if (!to || 'why' in to) throw new Refusal(to?.why ?? ENDED);
  const left = await room(seat, context);
  if (left === undefined || left >= needed) return to;
  throw new Refusal(
    `This needs ${megabytes(needed)} MB, and this guest's storage has room for ${Math.floor(left / 2 ** 20).toLocaleString('en-US')} MB. ${then}`
  );
}

export function growth(files: readonly Entry[], base: Base, gone: readonly string[]): number {
  const freed = (paths: readonly string[]) =>
    paths.reduce((sum, path) => sum + (base.files.get(path)?.size ?? 0), 0);
  let more = -freed(gone);
  let needed = 0;
  for (const part of chunked(files)) {
    const size = sizeOf(part);
    needed = Math.max(needed, more + size);
    more += size - freed(part.map(({ path }) => path));
  }
  return needed;
}

type Updating = Pick<AddingOptions, 'find' | 'accounts' | 'plans' | 'floor' | 'free'>;

export async function planUpdate(
  { seat, copy, base }: { seat: SeatRecord; copy: CopyRecord; base: Base },
  { preview, secrets = [] }: Chosen,
  { find, accounts, plans, floor, free }: Updating,
  context: Context
): Promise<number> {
  unlocked(floor)();
  const { seen, files } = chosenIn(find(preview), copy.id, secrets);
  await spaceFor(sizeOf(files), free);
  const { links, gone = [] } = seen;
  await opened(accounts, seat, { needed: growth(files, base, gone), then: OTHERS }, context);
  await plans.write(nextOf(copy.id), { files, links, gone }, context);
  return files.length;
}

export function adder(options: AddingOptions) {
  const { find, accounts, plans, copies, record, seated, floor, free } = options;
  return async (id: string, { preview, secrets = [] }: Chosen, context: Context): Promise<void> => {
    unlocked(floor)();
    const { seen, files } = chosenIn(find(preview), undefined, secrets);
    const seat = await seated(id);
    if (!seat) throw new Refusal(ENDED);
    if (seat.agentId !== seen.agentId) throw new Refusal(OTHER);
    const { path, links, source, inode } = seen;
    const { mounts } = await accounts.around(context);
    stillLinked(path, { source, then: LOOK_AGAIN }, mounts);
    const own = (await copies(context)).filter((copy) => copy.seat === id);
    const has = own.filter(({ failed, taken }) => failed === undefined && taken === undefined);
    if (has.some((copy) => within(copy.path, path) || within(path, copy.path)))
      throw new Refusal(HAS_IT);
    if (!files.length && !links.length) throw new Refusal(NOTHING);
    await spaceFor(sizeOf(files), free);
    const to = await opened(accounts, seat, { needed: sizeOf(files), then: SMALLER }, context);
    const copy: CopyRecord = {
      id: crypto.randomUUID(),
      seat: id,
      path,
      name: await freeName(
        to,
        basename(path),
        own.filter(({ stored }) => !stored).map(({ name }) => name)
      ),
      source,
      ...(source === null || inode === undefined ? {} : { inode }),
      at: Date.now(),
      done: 0,
      total: files.length + links.length,
      missed: [],
      settled: [],
    };
    await plans.write(copy.id, { files, links }, context);
    await record(copy);
  };
}
