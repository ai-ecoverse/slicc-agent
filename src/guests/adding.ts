import type { Context } from '@earendil-works/chord/context';
import { within } from '../dreams/paths.ts';
import { basename } from '../kernel/paths.ts';
import { sizeOf } from './checking.ts';
import { isLinked } from './files.ts';
import { type CopyRecord, Refusal } from './folder-types.ts';
import { folded } from './names.ts';
import type { Opened, Opening } from './opening.ts';
import type { Approved, Plans } from './plans.ts';
import { type Previewed, type PreviewsOptions, spaceFor, unlocked } from './previews.ts';
import type { SeatRecord } from './seats.ts';

const OLD = 'This preview is too old. Look at the folder again.';
const NOTHING = 'There is nothing to copy. Choose at least one file.';
const OTHER = 'This preview was made for another guest. Look at the folder again.';
const ENDED = "This guest's seat has ended.";
const HAS_IT =
  'This guest already has a copy of this folder, of one inside it or of one around it.';

export interface AddingOptions {
  find(preview: string): Previewed | undefined;
  accounts: Pick<Opening, 'files' | 'around'>;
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

export function adder(options: AddingOptions) {
  const { find, accounts, plans, copies, record, seated, floor, free } = options;
  return async (
    id: string,
    { preview, secrets = [] }: { preview: string; secrets?: readonly string[] },
    context: Context
  ): Promise<void> => {
    unlocked(floor)();
    const seen = find(preview);
    const chosen = secrets.map((handle) => seen?.secrets.get(handle));
    if (!seen || chosen.includes(undefined)) throw new Refusal(OLD);
    const seat = await seated(id);
    if (!seat) throw new Refusal(ENDED);
    if (seat.agentId !== seen.agentId) throw new Refusal(OTHER);
    const { path, links } = seen;
    const own = (await copies(context)).filter((copy) => copy.seat === id);
    const has = own.filter(({ failed, taken }) => failed === undefined && taken === undefined);
    if (has.some((copy) => within(copy.path, path) || within(path, copy.path)))
      throw new Refusal(HAS_IT);
    const files: Approved[] = [
      ...seen.files,
      ...[...new Set(chosen)].map((file) => ({ ...(file as Approved), secret: true as const })),
    ].sort((a, b) => (a.path < b.path ? -1 : 1));
    if (!files.length && !links.length) throw new Refusal(NOTHING);
    await spaceFor(sizeOf(files), free);
    const to = await accounts.files(seat, context, true);
    if (!to || 'why' in to) throw new Refusal(to?.why ?? ENDED);
    const { mounts } = await accounts.around(context);
    const copy: CopyRecord = {
      id: crypto.randomUUID(),
      seat: id,
      path,
      name: await freeName(
        to,
        basename(path),
        own.filter(({ stored }) => !stored).map(({ name }) => name)
      ),
      mounted: isLinked(path, mounts),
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
