import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { quote } from '../kernel/env.ts';
import type { GuestAccounts } from './accounts.ts';
import type { CopyRecord, GuestFolder, GuestFolderRecord } from './folder-types.ts';
import type { Plans, Rooted } from './plans.ts';
import { DAY_MS, type Open, openIn } from './policy.ts';
import { dueAt, endedAt, type Spot, type Spots, untilOf } from './spots.ts';

const HOUR_MS = 60 * 60 * 1000;

type Compared = Pick<GuestFolder, 'state'> & Open;

export interface ExpiryOptions {
  accounts: Pick<GuestAccounts, 'quiet' | 'rooted' | 'onWork'>;
  records: {
    since(context: typeof BACKGROUND_CONTEXT): Promise<number>;
    of(seat: string, context: typeof BACKGROUND_CONTEXT): Promise<GuestFolderRecord>;
    change(seat: string, change: (record: GuestFolderRecord) => void): Promise<void>;
    changeCopy(id: string, change: (copy: CopyRecord) => void): Promise<void>;
    dropCopy(id: string): Promise<void>;
  };
  spots: Pick<Spots, 'seatsNow' | 'copies'>;
  plans: Pick<Plans, 'forget'>;
  root: Pick<Rooted, 'run'>;
  compared(spot: Spot, own: readonly CopyRecord[], since: number): Promise<Compared | null>;
  serial<T>(work: () => Promise<T>): Promise<T>;
  leaving(): void;
  now(): number;
}

export function expiring(options: ExpiryOptions) {
  const { accounts, records, spots, plans, root, compared, serial, leaving, now } = options;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let waiting = false;
  let closed = false;

  const ready = async ({ seat, copy }: Spot, own: readonly CopyRecord[]): Promise<boolean> => {
    if (copy) return copy.stored === true;
    if (!own.every(({ stored }) => stored)) return false;
    return (await accounts.quiet(seat)) || (await accounts.rooted(seat)) === null;
  };
  const note = ({ seat, copy }: Spot) => {
    const noticed = (record: { noticed?: number }) => {
      record.noticed = now();
    };
    return copy ? records.changeCopy(copy.id, noticed) : records.change(seat.id, noticed);
  };
  const purge = async ({ seat, copy }: Spot) => {
    if (copy) {
      await plans.forget(copy.id, BACKGROUND_CONTEXT);
      await records.dropCopy(copy.id);
      return;
    }
    const home = quote((await accounts.rooted(seat))?.home ?? '');
    await root.run(
      `[ -d ${home} ] || exit 0\nshopt -s dotglob nullglob\ncd -- ${home} && rm -rf -- ./*`,
      BACKGROUND_CONTEXT
    );
    await records.change(seat.id, (record) => {
      record.emptied = now();
    });
  };
  const one = async (spot: Spot, own: readonly CopyRecord[], since: number): Promise<boolean> => {
    const { seat, copy } = spot;
    const record = copy ?? (await records.of(seat.id, BACKGROUND_CONTEXT));
    const from = copy?.taken ?? endedAt(seat, now());
    if (from === null || 'emptied' in record) return false;
    const due = dueAt(from, since);
    if (now() < due - DAY_MS) return false;
    if (!(await ready(spot, own))) {
      waiting = true;
      return false;
    }
    if (record.noticed === undefined) {
      const found = await compared(spot, own, since);
      if (found?.state === 'failed') return false;
      if (found && openIn(found)) {
        await note(spot);
        return true;
      }
    }
    if (now() < untilOf(due, record.noticed)) return record.noticed !== undefined;
    await purge(spot);
    return true;
  };
  const check = async () => {
    waiting = false;
    const since = await records.since(BACKGROUND_CONTEXT);
    const all = await spots.copies();
    let changed = false;
    for (const seat of Object.values(await spots.seatsNow(BACKGROUND_CONTEXT))) {
      const own = all.filter((copy) => copy.seat === seat.id);
      for (const copy of [...own, undefined])
        changed = (await one({ seat, copy }, own, since)) || changed;
    }
    if (changed) leaving();
  };
  const run = () => {
    clearTimeout(timer);
    if (closed) return;
    timer = setTimeout(run, HOUR_MS);
    void serial(check).catch(() => undefined);
  };
  const off = accounts.onWork(() => {
    if (waiting) run();
  });
  run();
  return {
    close() {
      closed = true;
      off();
      clearTimeout(timer);
    },
  };
}
