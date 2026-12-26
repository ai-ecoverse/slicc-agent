import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createState, type State } from '../state.ts';
import type { GuestAccounts } from './accounts.ts';
import { FORBIDDEN, offerOf, type Possible, workOfSeat } from './free.ts';
import type { GuestPolicy } from './policy.ts';
import { type GuestWork, liveSeat, type SeatRecord, seatIn, type WorkOffer } from './seats.ts';

const NOTHING: Possible = { limited: false, closed: false, offline: false };
const GONE = 'There is no such guest any more.';
const UNKNOWN = "A guest works 'free' or 'asks'.";

export interface WorkingOptions {
  accounts:
    | Pick<GuestAccounts, 'active' | 'possible' | 'possibleFor' | 'onPrograms' | 'goOn'>
    | undefined;
  policy(): GuestPolicy;
  policies: State<unknown> | undefined;
  write(
    change: (seats: Record<string, SeatRecord>) => SeatRecord | undefined
  ): Promise<SeatRecord | undefined>;
  now(): number;
}

export function freeWork(options: WorkingOptions) {
  const { accounts, policy, policies, write, now } = options;
  const general = () => accounts?.possible.general.value ?? NOTHING;
  const offer = createState<WorkOffer>(offerOf(policy(), general()));
  const shown = (record: SeatRecord): GuestWork =>
    workOfSeat(record, policy(), accounts?.possible.seats.value[record.id] ?? general());
  const on = (id: string, change: (record: SeatRecord) => void) =>
    write((seats) => {
      const record = seatIn(seats, id);
      if (!record || !liveSeat(record, now())) return undefined;
      change(record);
      return record;
    });
  const watch = (changed: () => void): (() => void) => {
    const again = () => {
      offer.replace(BACKGROUND_CONTEXT, offerOf(policy(), general()));
      changed();
    };
    const offs = [
      policies?.subscribe(again),
      accounts?.possible.general.subscribe(again),
      accounts?.possible.seats.subscribe(changed),
      accounts?.onPrograms((id, what) => {
        void on(id, (record) => {
          if (what === 'quiet') delete record.running;
          else if (record.work === 'free') record.held = 'programs';
        }).catch(() => undefined);
      }),
    ];
    return () => {
      for (const off of offs) off?.();
    };
  };
  return {
    offer: offer as State<WorkOffer>,
    shown,
    async choose(id: string, work: unknown): Promise<{ error: string | null }> {
      if (work !== 'free' && work !== 'asks') return { error: UNKNOWN };
      if (work === 'free' && !policy().freeWork) return { error: FORBIDDEN };
      const kept = await on(id, (record) => {
        delete record.held;
        if (work === 'free') record.work = work;
        else delete record.work;
      });
      if (kept && work === 'free') accounts?.goOn({ id });
      return { error: kept ? null : GONE };
    },
    async free(id: string, tool: string): Promise<boolean> {
      if (!accounts?.active) return false;
      const possible = await accounts.possibleFor({ id });
      if (tool === 'bash' && !possible.offline) return false;
      const kept = await on(id, (record) => {
        if (workOfSeat(record, policy(), possible).state === 'free') record.running ??= now();
      });
      return kept !== undefined && workOfSeat(kept, policy(), possible).state === 'free';
    },
    watch,
  };
}
