import type { GuestPolicy } from './policy.ts';
import type { GuestWork, SeatRecord, WorkOffer } from './seats.ts';

export type Possible = { limited: boolean; closed: boolean; why?: string; offline: boolean };

const AGAIN = {
  crash:
    "SLICC stopped unexpectedly while one of this guest's programs was running, so each step needs approval again.",
  programs:
    'This guest had more than 64 programs running at once, so SLICC ended them, and each step needs approval again.',
} as const;

export type Held = keyof typeof AGAIN;

export const TOO_MANY =
  'More than 64 programs of this guest were running at the same time, so SLICC ended all of them. Start fewer at once.';

export const FORBIDDEN = "Your guest policy doesn't allow work without asking.";
const TURNED_OFF =
  'You turned this off for all guests in your approval policy, so each step needs approval.';
const UNLIMITED = "SLICC can't limit a guest's storage here yet, so each step needs approval.";
const OPEN =
  "SLICC can't keep a guest out of your other folders here yet, so each step needs approval.";
export const UNCONFIRMED =
  "SLICC couldn't confirm that guests are kept out of your other folders, so each step needs approval.";
const ONLINE =
  "Changes to files there run right away. Each command needs approval, because in this browser a guest's programs can reach your local servers and look up internet addresses. They still can't open websites or your files.";

const notHere = (
  policy: Pick<GuestPolicy, 'freeWork'>,
  { limited, closed, why = OPEN }: Possible
) => {
  if (!policy.freeWork) return TURNED_OFF;
  if (!closed) return why;
  return limited ? undefined : UNLIMITED;
};

const noted = ({ offline }: Possible) => (offline ? {} : { note: ONLINE });

export function offerOf(policy: Pick<GuestPolicy, 'freeWork'>, possible: Possible): WorkOffer {
  const why = notHere(policy, possible);
  return why === undefined ? { state: 'offered', ...noted(possible) } : { state: 'off', why };
}

export function pausedWork(work: GuestWork, paused: string | undefined): GuestWork {
  if (paused === undefined || paused === TOO_MANY || work.state === 'asks') return work;
  return { state: 'held', why: paused, again: false };
}

export function workOfSeat(
  { work, held }: Pick<SeatRecord, 'work' | 'held'>,
  policy: Pick<GuestPolicy, 'freeWork'>,
  possible: Possible
): GuestWork {
  if (work !== 'free') return { state: 'asks' };
  const why = notHere(policy, possible);
  if (why !== undefined) return { state: 'held', why, again: false };
  if (held) return { state: 'held', why: AGAIN[held], again: true };
  return { state: 'free', ...noted(possible) };
}
