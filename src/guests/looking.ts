import type { Context } from '@earendil-works/chord/context';
import { scrubHold, scrubValues } from '../secrets/scrub.ts';
import { within } from './clean-up.ts';
import { landing, MAX_TEXT, type Read, readGuests, readOwners } from './compare.ts';
import { CHANGED, equal, GONE, type Looked, Refusal, type Seen, wasOf } from './folder-types.ts';
import type { Landing, Near, OwnerSide, Target } from './into.ts';
import { unseenIn } from './names.ts';
import {
  acceptedAs,
  conflictOf,
  goneVersion,
  groupOf,
  type Row,
  settledIn,
  takenAs,
  versionOf,
} from './rows.ts';
import { isFolder, type Spot, type Spots } from './spots.ts';

const VAULT_MS = 5000;

type Sides = {
  row: Row;
  file: Read | null;
  theirs: Read | null;
  to: Target | null;
  free: boolean;
};

function problemOf({ file, theirs }: Sides, readable: boolean): Looked['problem'] {
  if (!readable) return 'locked';
  const hidden = [file, theirs].find((one) => one?.text === null);
  if (!hidden) return undefined;
  return hidden.size > MAX_TEXT ? 'too-large' : 'not-text';
}

function lookedAt(sides: Sides, texts: readonly (string | null)[] | null) {
  const { row, file, theirs, to, free } = sides;
  const problem = problemOf(sides, texts !== null);
  const known = file ?? theirs ?? undefined;
  const group = groupOf(row.raw, to, known) ?? row.look;
  const [before = null, after = null] = texts ?? [];
  const was = theirs?.executable ?? false;
  const is = file?.executable ?? was;
  const same = before === (theirs?.text ?? null) && after === (file?.text ?? null);
  const looked: Omit<Looked, 'version'> = {
    before,
    after,
    ...(problem ? { problem } : {}),
    ...(is === was ? {} : { executable: { before: was, after: is } }),
    ...(texts && !same ? { redacted: true } : {}),
  };
  const can = free && problem !== 'locked' && !(problem && group === 'steers');
  return { looked, can, alone: group !== null || !known?.plain };
}

export interface LookingOptions {
  spots: Pick<Spots, 'sourceOf' | 'picked' | 'known'>;
  owner: Pick<OwnerSide, 'put' | 'remove'>;
  locked(): boolean;
  busy(seat: Spot['seat']): boolean;
  issue(seen: Seen): Promise<string>;
}

export function looking({ spots, owner, locked, busy, issue }: LookingOptions) {
  const { sourceOf, picked, known } = spots;
  const reading = async (spot: Spot, path: string, context: Context): Promise<Read | null> => {
    const source = await sourceOf(spot, context);
    if (!source || 'why' in source) throw new Refusal(source?.why ?? GONE);
    const file = await readGuests(source, path);
    if (file ? 'blocked' in file : !spot.copy || !(await isFolder(source)))
      throw new Refusal(CHANGED);
    return file as Read | null;
  };
  const shownTexts = async ({ file, theirs }: Sides, context: Context) => {
    if (locked()) return null;
    return within(VAULT_MS, context, async ({ abortSignal }) => {
      await scrubHold().ready(abortSignal);
      const signal = abortSignal ? { signal: abortSignal } : {};
      return scrubValues([theirs?.text ?? null, file?.text ?? null], signal);
    }).catch(() => null);
  };

  const reached = (spot: Spot, context: Context): Promise<Target | null> =>
    picked(spot, context).catch((error: unknown) => {
      if (spot.copy && error instanceof Refusal) return null;
      throw error;
    });

  const look = async (
    spot: Spot,
    id: string,
    row: Row,
    context: Context,
    without = false
  ): Promise<Looked> => {
    const path = row.raw;
    const file = await reading(spot, path, context);
    if ((row.status === 'deleted') !== (file === null)) throw new Refusal(CHANGED);
    const to = without ? null : await reached(spot, context);
    const end = to && `${to.into}/${path}`;
    const at = to && (await landing(to.client.fs, to.into)(path));
    const theirs = to && end && at === 'file' ? await readOwners(to.client.fs, end) : null;
    if (to?.source && !(await reached(spot, context))) return look(spot, id, row, context, true);
    const settled = new Set(spot.copy?.settled);
    const base = await known(spot.copy);
    const conflict = await conflictOf(path, { theirs, guests: file }, { base, settled });
    const nameable = file
      ? !unseenIn(path, Boolean(to?.source))
      : theirs !== null && base?.whole === true;
    const free = at !== null && at !== 'clash' && !conflict && nameable;
    const sides = { row, file, theirs, to, free };
    const { looked, can, alone } = lookedAt(sides, await shownTexts(sides, context));
    const version = await (file ? versionOf(path, file) : goneVersion(path));
    if (!can || !end) return { version, ...looked };
    const about = { folder: id, path, version, to: end, was: wasOf(theirs), alone };
    const { sha, executable } = file ?? { sha: '', executable: false };
    const gone = file ? {} : { gone: true as const };
    return { version, ...looked, handle: await issue({ ...about, sha, executable, ...gone }) };
  };
  const isGone = async ({ seat, copy }: Spot, path: string): Promise<boolean> => {
    const { gone, whole = false } = (await known(copy)) ?? {};
    return gone ? gone.includes(path) : whole && !busy(seat);
  };
  const take = async (
    spot: Spot,
    given: Omit<Landing, 'seat'>,
    near: Near,
    context: Context
  ): Promise<string[]> => {
    const { seen, into } = given;
    const file = await reading(spot, seen.path, context);
    const same = seen.gone
      ? !file && (await isGone(spot, seen.path))
      : file !== null && equal(file, seen);
    if (!same) throw new Refusal(CHANGED);
    const landing = { ...given, seat: spot.seat };
    await (file ? owner.put(file.bytes, landing, near, context) : owner.remove(landing, near));
    const settled = await settledIn(seen.version, into as string);
    if (!spot.copy) return [settled];
    return [settled, await acceptedAs(seen.path, file), await takenAs(seen.path, file)];
  };
  return { look, take };
}
