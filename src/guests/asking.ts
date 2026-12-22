import type { Context } from '@earendil-works/chord/context';
import type { Harness } from '@earendil-works/pi-durable';
import { GuestsDoc, liveSeat, seatIn } from './seats.ts';
import { taggedTaints } from './tags.ts';

type Reader = Pick<Harness, 'snapshot'>;

export interface GuestsAsking {
  seats: string[];
  names: string[];
  taints: Awaited<ReturnType<typeof taggedTaints>>;
}

export const UNNAMED = 'unknown';
export const NAMES_LENGTH = 100;

export async function guestsAsking(
  harness: Reader,
  tags: readonly string[],
  context: Context
): Promise<GuestsAsking | undefined> {
  const taints = await taggedTaints(harness, tags, context);
  if (!taints.length) return undefined;
  const kept = (await harness.snapshot(GuestsDoc, context))?.seats;
  const ids = [...new Set(taints.map((taint) => taint.seat))];
  const seats = ids.filter((id) => id !== null);
  const names = ids.map((id) => (id === null ? undefined : seatIn(kept, id)?.label) ?? UNNAMED);
  return { seats, names, taints };
}

export function guestRun(on: string, names: readonly string[]): string {
  const listed = names.join(', ');
  const who = names.length > 1 ? `A run of guests on ${on}` : `A guest's run on ${on}`;
  if (listed === UNNAMED || listed.length > NAMES_LENGTH) return who;
  return `${who} (${listed})`;
}

export async function seatsLive(
  harness: Reader,
  seats: readonly string[],
  at: number,
  context: Context
): Promise<boolean> {
  const kept = (await harness.snapshot(GuestsDoc, context))?.seats;
  return seats.every((id) => liveSeat(seatIn(kept, id), at));
}
