import type { Context } from '@earendil-works/chord/context';
import type { GuestAccounts } from './accounts.ts';
import { fullNote, type Pair, started } from './carrying.ts';
import { type CopyRecord, LOST, Refusal } from './folder-types.ts';
import type { Opened } from './opening.ts';
import { nextOf, type Plans } from './plans.ts';
import type { SeatRecord } from './seats.ts';
import { baseOf, isFolder } from './spots.ts';
import { updated } from './updating.ts';

const FREE = 'Take back another copy of this guest, then update this one again.';

export interface RenewingOptions {
  accounts: Pick<GuestAccounts, 'inside' | 'rooted'>;
  plans: Pick<Plans, 'read' | 'write'>;
  between(copy: CopyRecord, seat: SeatRecord, to: Opened, context: Context): Promise<Pair>;
  open(): void;
  change(id: string, change: (copy: CopyRecord) => void): Promise<void>;
  changed(id: string): void;
}

export function renewing({ accounts, plans, between, open, change, changed }: RenewingOptions) {
  return async (copy: CopyRecord, seat: SeatRecord, context: Context): Promise<void> => {
    const { id } = copy;
    const before = await plans.read(id);
    const next = await plans.read(nextOf(id));
    const own = await accounts.rooted(seat);
    if (!before || !next || !own) throw new Refusal(LOST);
    const client = await accounts.inside(seat);
    const pair = await between(copy, seat, { ...own, client, fs: client.fs, kept: false }, context);
    const done = (more: (kept: CopyRecord) => void) =>
      change(id, (kept) => {
        delete kept.updating;
        more(kept);
      });
    if (!(await isFolder({ ...pair.to, home: pair.root }))) return done(() => undefined);
    await started(client, ['chmod', '-R', 'u+rwX', '--', pair.root], context);
    const known = baseOf(before, copy).files;
    const files = before.files.filter(({ path }) => known.has(path));
    const { plan, missed, left } = await updated(
      { ...before, files },
      next,
      {
        pair,
        open,
        save: (saved) => plans.write(id, { ...before, ...saved, files: before.files }, context),
        progress: async (count) => {
          await change(id, (kept) => {
            if (kept.updating) kept.updating.done = count;
          });
          changed(id);
        },
      },
      context
    );
    await plans.write(id, plan, context);
    await done((kept) => {
      kept.total = plan.files.length + plan.links.length;
      Object.assign(kept, { done: kept.total, missed: [], late: missed });
      kept.beside = plan.beside?.length ?? 0;
      kept.renewed = true;
      delete kept.short;
      if (left.length) kept.short = fullNote(left, 'updating', FREE);
    });
  };
}
