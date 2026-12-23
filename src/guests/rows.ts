import { within } from '../dreams/paths.ts';
import { textHash } from '../memory/origin.ts';
import {
  type Blocked,
  each,
  type FileSeen,
  type Found,
  landing,
  readGuests,
  readOwners,
  type remembering,
  type Source,
  type Walk,
  walked,
} from './compare.ts';
import { equal, type GuestChange, type Seen, type Was, wasOf } from './folder-types.ts';
import type { Target } from './into.ts';
import { lookOf, unseenIn } from './names.ts';

export const LISTED = 200;

export type Row = GuestChange & { raw: string; seen?: Seen };

export type Rows = {
  changes: Row[];
  more?: { steers: number; runs: number; rest: number };
};

const short = async (parts: readonly unknown[]): Promise<string> =>
  (await textHash(JSON.stringify(parts))).slice(0, 32);

export const versionOf = (path: string, { sha, executable }: Pick<Seen, 'sha' | 'executable'>) =>
  short([path, sha, executable]);

export const settledIn = (version: string, into: string) => short([version, into]);

export const goneVersion = (path: string) => short([path, 'deleted']);

export const acceptedAs = (path: string, theirs: Was) =>
  short(['accepted', path, theirs?.sha ?? null]);

export type Base = {
  files: ReadonlyMap<string, NonNullable<Was> & { size: number }>;
  links: ReadonlySet<string>;
};

export async function conflictOf(
  path: string,
  theirs: Was,
  { base, settled }: Pick<Comparing, 'base' | 'settled'>
): Promise<Blocked | undefined> {
  const was = base?.files.get(path) ?? null;
  if (!base || equal(theirs, was) || settled.has(await acceptedAs(path, theirs))) return undefined;
  return was ? 'owner-changed' : 'not-copied';
}

const below = (path: string): string =>
  path
    .split('/')
    .slice(path.startsWith('/home/') ? 3 : 2)
    .join('/');

export const groupOf = (
  path: string,
  to: Pick<Target, 'into'> | null,
  file?: Pick<FileSeen, 'executable' | 'script'>
) => lookOf(to ? below(`${to.into}/${path}`) : path, Boolean(file?.executable || file?.script));

const named = ({ look }: Row) => look ?? 'rest';
const ORDER = { steers: 0, runs: 1, rest: 2 };

function cutOff(rows: Row[]): Rows {
  rows.sort((a, b) => ORDER[named(a)] - ORDER[named(b)] || (a.raw < b.raw ? -1 : 1));
  const changes = rows.splice(0, LISTED);
  if (!rows.length) return { changes };
  const more = { steers: 0, runs: 0, rest: 0 };
  for (const row of rows) more[named(row)] += 1;
  return { changes, more };
}

export interface Comparing {
  key: string;
  source: Source;
  to: Target | null;
  settled: ReadonlySet<string>;
  walk: Walk;
  base?: Base | undefined;
  files: ReturnType<typeof remembering>;
  issue(seen: Seen): Promise<string>;
}

export async function rowsOf(
  { key, source, to, settled, walk, base, files, issue }: Comparing,
  signal: AbortSignal | undefined
): Promise<Rows & { cut: boolean }> {
  const spot = to && landing(to.client.fs, to.into);
  const guests = async ({
    path,
    stat,
    blocked,
  }: Found): Promise<FileSeen | { blocked: Blocked }> => {
    if (blocked || !stat) return { blocked: blocked ?? 'unreadable' };
    const read = async () => (await readGuests(source, path)) ?? { blocked: 'unreadable' as const };
    return files.seen(`${source.home}/${path}`, stat, read);
  };
  const against = async (target: Target, row: Row, file: FileSeen): Promise<Row | null> => {
    const { raw: path, version, look } = row;
    if (settled.has(await settledIn(version, target.into))) return null;
    const at = await spot?.(path);
    if (at === 'clash') return { ...row, blocked: 'clash' };
    const { fs } = target.client;
    const end = `${target.into}/${path}`;
    const theirs =
      at === 'file' ? await files.seen(end, await fs.lstat(end), () => readOwners(fs, end)) : null;
    if (theirs && equal(theirs, file)) return null;
    const compared: Row = { ...row, status: theirs ? 'modified' : 'added' };
    const blocked = await conflictOf(path, theirs, { base, settled });
    if (blocked) return { ...compared, blocked };
    if (look !== null || !file.plain) return compared;
    const { sha, executable } = file;
    const seen = { folder: key, path, version, sha, executable, to: end, was: wasOf(theirs) };
    return { ...compared, seen: { ...seen, alone: false } };
  };
  const rowOf = async (found: Found): Promise<Row | null> => {
    const { path, size } = found;
    const file = await guests(found);
    const stopped = 'blocked' in file;
    const was = base?.files.get(path);
    if (stopped ? file.blocked === 'link' && base?.links.has(path) : was && equal(file, was))
      return null;
    const version = await (stopped ? short([path, file.blocked, size]) : versionOf(path, file));
    if (settled.has(version)) return null;
    const look = groupOf(path, to, stopped ? undefined : file);
    const status = was ? 'modified' : 'added';
    const row: Row = { raw: path, path, status, size, version, look };
    if (stopped) return { ...row, blocked: file.blocked };
    if (unseenIn(path, to?.mounted ?? false)) return { ...row, blocked: 'name' };
    return to ? against(to, row, file) : row;
  };
  const missing = async (path: string, was: NonNullable<Was> & { size: number }) => {
    const version = await goneVersion(path);
    if (settled.has(version)) return null;
    const row: Row = { raw: path, path, status: 'deleted', size: was.size, version, look: null };
    if (!to) return row;
    const { fs } = to.client;
    const end = `${to.into}/${path}`;
    if ((await spot?.(path)) !== 'file') return null;
    const theirs = await files.seen(end, await fs.lstat(end), () => readOwners(fs, end));
    if (!theirs) return null;
    const known: Row = { ...row, size: theirs.size, look: groupOf(path, to, theirs) };
    const blocked = await conflictOf(path, theirs, { base, settled });
    if (blocked) return { ...known, blocked };
    if (known.look !== null || !theirs.plain) return known;
    const about = { folder: key, path, version, sha: '', executable: false, to: end };
    return { ...known, seen: { ...about, was: wasOf(theirs), alone: false, gone: true as const } };
  };
  const { found, cut } = await walked(source, walk);
  const rows: Row[] = [];
  await each(found, async (one) => {
    signal?.throwIfAborted();
    const row = await rowOf(one);
    if (row) rows.push(row);
  });
  const seen = new Set(found.map(({ path }) => path));
  const shut = found.filter(({ blocked }) => blocked === 'unreadable').map(({ path }) => path);
  const gone = [...(cut ? [] : (base?.files ?? []))].filter(
    ([path]) => !seen.has(path) && !shut.some((dir) => !dir || within(path, dir))
  );
  await each(gone, async ([path, was]) => {
    signal?.throwIfAborted();
    const row = await missing(path, was);
    if (row) rows.push(row);
  });
  const listed = cutOff(rows);
  for (const row of listed.changes) if (row.seen) row.handle = await issue(row.seen);
  return { ...listed, cut };
}
