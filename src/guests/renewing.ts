import type { Context } from '@earendil-works/chord/context';
import type { GuestAccounts } from './accounts.ts';
import { fullNote, type Pair, started } from './carrying.ts';
import { ended } from './ending.ts';
import { type CopyRecord, LOST, Refusal } from './folder-types.ts';
import { Relinked } from './links.ts';
import type { Opened } from './opening.ts';
import { nextOf, type Plan, type Plans } from './plans.ts';
import type { Base } from './rows.ts';
import type { SeatRecord } from './seats.ts';
import { baseOf, HALFWAY, isFolder } from './spots.ts';
import { updated } from './updating.ts';

const FREE = {
  guest: 'Take back another copy of this guest, then update this one again.',
  browser: 'Make room in it, then update this copy again.',
};

export interface RenewingOptions {
  accounts: Pick<GuestAccounts, 'inside' | 'rooted'>;
  plans: Pick<Plans, 'read' | 'write'>;
  between(
    copy: CopyRecord,
    seat: SeatRecord,
    to: Opened,
    files: Base['files'],
    context: Context
  ): Promise<Pair>;
  open(): void;
  change(id: string, change: (copy: CopyRecord) => void): Promise<void>;
  changed(id: string): void;
}

export function renewing({ accounts, plans, between, open, change, changed }: RenewingOptions) {
  const read = async (copy: CopyRecord) => {
    const before = await plans.read(copy.id);
    const next = await plans.read(nextOf(copy.id));
    if (!before || !next) return null;
    const known = baseOf(before, copy).files;
    const files = before.files.filter(({ path }) => known.has(path));
    return { before, known, own: { ...before, files }, next };
  };
  const write = async (id: string, plan: Plan, more: Partial<CopyRecord>, context: Context) => {
    await plans.write(id, plan, context);
    const total = plan.files.length + plan.links.length;
    await change(id, (kept) => {
      delete kept.updating;
      delete kept.short;
      Object.assign(kept, { total, done: total, missed: [], late: [], renewed: true, ...more });
      kept.beside = plan.beside?.length ?? 0;
    });
  };
  const stop = async (
    copy: CopyRecord,
    { to, root }: Pick<Pair, 'to' | 'root'>,
    more: Partial<CopyRecord>,
    context: Context
  ): Promise<void> => {
    const lists = await read(copy);
    if (!lists) return;
    const { own, next } = lists;
    const there = await isFolder({ ...to, home: root });
    await write(copy.id, there ? await ended(own, next, { to, root }) : own, more, context);
  };
  const renew = async (copy: CopyRecord, seat: SeatRecord, context: Context): Promise<void> => {
    const { id } = copy;
    const lists = await read(copy);
    const opened = await accounts.rooted(seat);
    if (!lists || !opened) throw new Refusal(LOST);
    const { before, known, own, next } = lists;
    const client = await accounts.inside(seat);
    const to = { ...opened, client, fs: client.fs, kept: false };
    const root = `${to.home}/${copy.name}`;
    const update = async () => {
      const pair = await between(copy, seat, to, known, context);
      await pair.sure();
      if (!(await isFolder({ ...to, home: root })))
        return change(id, (kept) => {
          delete kept.updating;
        });
      await started(client, ['chmod', '-R', 'u+rwX', '--', root], context);
      const save = (saved: Plan) =>
        plans.write(id, { ...before, ...saved, files: before.files }, context);
      const progress = async (count: number) => {
        await change(id, (kept) => {
          if (kept.updating) kept.updating.done = count;
        });
        changed(id);
      };
      const using = { pair, open, save, progress };
      const { plan, missed, left, full } = await updated(own, next, using, context);
      const short = left.length ? { short: fullNote(full, left, 'updating', FREE) } : {};
      await write(id, plan, { late: missed, ...short }, context);
    };
    await update().catch(async (error: unknown) => {
      if (!(error instanceof Relinked)) throw error;
      await started(client, ['rm', '-rf', '--', `${to.home}/${HALFWAY}`], context);
      await stop(copy, { to, root }, { short: error.message }, context);
    });
  };
  return { renew, stop };
}
