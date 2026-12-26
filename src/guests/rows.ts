import { within } from '../dreams/paths.ts';
import { dirname } from '../kernel/paths.ts';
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
import { type Content, pairMoves } from './moves.ts';
import { folded, lookOf, unseenIn } from './names.ts';
import type { More } from './policy.ts';

export const LISTED = 200;

export type Row = GuestChange & { raw: string; seen?: Seen };

export type Rows = {
  changes: Row[];
  more?: More;
};

const short = async (parts: readonly unknown[]): Promise<string> =>
  (await textHash(JSON.stringify(parts))).slice(0, 32);

export const versionOf = (path: string, { sha, executable }: Pick<Seen, 'sha' | 'executable'>) =>
  short([path, sha, executable]);

export const settledIn = (version: string, into: string) => short([version, into]);

export const goneVersion = (path: string) => short([path, 'deleted']);

export const acceptedAs = (path: string, theirs: Was) =>
  short(['accepted', path, theirs?.sha ?? null]);

export const takenAs = (path: string, theirs: Was) =>
  short(['taken', path, theirs?.sha ?? null, theirs?.executable ?? null]);

export type Copied = NonNullable<Was> & { size: number; seen?: string | null; gone?: true };

export type Base = {
  files: ReadonlyMap<string, Copied>;
  links: ReadonlySet<string>;
  gone?: readonly string[] | undefined;
  whole: boolean;
  beside: ReadonlySet<string>;
};

export function goneFrom({ files }: Pick<Base, 'files'>, found: readonly Found[]): string[] {
  const seen = new Set(found.map(({ path }) => path));
  const shut = found.filter(({ blocked }) => blocked === 'unreadable').map(({ path }) => path);
  return [...files.keys()].filter(
    (path) => !seen.has(path) && !shut.some((dir) => !dir || within(path, dir))
  );
}

export async function conflictOf(
  path: string,
  { theirs, guests }: { theirs: Was; guests: Was },
  { base, settled }: Pick<Comparing, 'base' | 'settled'>
): Promise<Blocked | undefined> {
  const was = base?.files.get(path) ?? null;
  if (was?.seen !== undefined && was.seen === (guests?.sha ?? null)) return 'owner-changed';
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

const named = ({ look, status }: Row) => look ?? (status === 'deleted' ? 'deleted' : 'rest');
const ORDER = { steers: 0, runs: 1, rest: 2, deleted: 3 };

const MADE = new Set(['node_modules', '__pycache__', '.git']);

function madeIn(paths: readonly string[]): (path: string) => boolean {
  const environments = new Set(
    paths.filter((path) => path.endsWith('/pyvenv.cfg')).map((path) => dirname(path))
  );
  return (path) => {
    const parts = path.split('/');
    return parts.some(
      (part, i) => MADE.has(folded(part)) || environments.has(parts.slice(0, i).join('/'))
    );
  };
}

function cutOff(rows: Row[], made: (path: string) => boolean): Rows {
  const places = new Map(
    rows.map((row) => {
      const kind = ORDER[named(row)];
      return [row, kind && made(row.raw) ? kind + 4 : kind];
    })
  );
  const placeOf = (row: Row) => places.get(row) as number;
  rows.sort((a, b) => placeOf(a) - placeOf(b) || (a.raw < b.raw ? -1 : 1));
  const changes = rows.splice(0, LISTED);
  if (!rows.length) return { changes };
  const more: More = { steers: 0, runs: 0, rest: 0, deleted: 0 };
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
  const ownersAt = async ({ client: { fs }, into }: Target, path: string) => {
    if ((await spot?.(path)) !== 'file') return null;
    const end = `${into}/${path}`;
    return files.seen(end, await fs.lstat(end), () => readOwners(fs, end));
  };
  const against = async (target: Target, row: Row, file: FileSeen): Promise<Row | null> => {
    const { raw: path, version, look } = row;
    if (settled.has(await settledIn(version, target.into))) return null;
    if ((await spot?.(path)) === 'clash') return { ...row, blocked: 'clash' };
    const end = `${target.into}/${path}`;
    const theirs = await ownersAt(target, path);
    if (theirs && equal(theirs, file)) return null;
    const compared: Row = { ...row, status: theirs ? 'modified' : 'added' };
    const blocked = await conflictOf(path, { theirs, guests: file }, { base, settled });
    if (blocked) return { ...compared, blocked };
    if (look !== null || !file.plain) return compared;
    const { sha, executable } = file;
    const seen = { folder: key, path, version, sha, executable, to: end, was: wasOf(theirs) };
    return { ...compared, seen: { ...seen, alone: false } };
  };
  const lookAt = (path: string, file?: FileSeen) =>
    groupOf(path, to, file) ?? (made(path) ? 'runs' : null);
  const added: Content[] = [];
  const deleted: Content[] = [];
  const rowOf = async (found: Found): Promise<Row | null> => {
    const { path, size } = found;
    const file = await guests(found);
    const stopped = 'blocked' in file;
    const was = base?.files.get(path);
    if (stopped ? file.blocked === 'link' && base?.links.has(path) : was && equal(file, was))
      return null;
    if (!stopped && base && !was && file.size) added.push({ path, sha: file.sha });
    const version = await (stopped ? short([path, file.blocked, size]) : versionOf(path, file));
    if (settled.has(version)) return null;
    const look = lookAt(path, stopped ? undefined : file);
    const status = was ? 'modified' : 'added';
    const row: Row = { raw: path, path, status, size, version, look };
    if (stopped) return { ...row, blocked: file.blocked };
    if (unseenIn(path, Boolean(to?.source))) return { ...row, blocked: 'name' };
    return to ? against(to, row, file) : row;
  };
  const missing = async (path: string, was: Copied) => {
    const version = await goneVersion(path);
    const row: Row = { raw: path, path, status: 'deleted', size: was.size, version, look: null };
    if (!to) return settled.has(version) ? null : row;
    const theirs = await ownersAt(to, path);
    if (!theirs) return null;
    if (theirs.size) deleted.push({ path, sha: theirs.sha });
    if (settled.has(version)) return null;
    const known: Row = { ...row, size: theirs.size, look: groupOf(path, to, theirs) };
    const blocked = await conflictOf(path, { theirs, guests: null }, { base, settled });
    if (blocked) return { ...known, blocked };
    if (known.look !== null || !theirs.plain || !base?.whole) return known;
    const end = `${to.into}/${path}`;
    const about = { folder: key, path, version, sha: '', executable: false, to: end };
    return { ...known, seen: { ...about, was: wasOf(theirs), alone: false, gone: true as const } };
  };
  const { found, cut } = await walked(source, walk);
  const gone = base?.gone ?? (base && !cut ? goneFrom(base, found) : []);
  const made = madeIn([...found.map(({ path }) => path), ...gone]);
  const rows: Row[] = [];
  const theirs = found.filter(({ path }) => !base?.beside.has(path));
  await each(theirs, async (one) => {
    signal?.throwIfAborted();
    const row = await rowOf(one);
    if (row) rows.push(row);
  });
  await each(gone, async (path) => {
    signal?.throwIfAborted();
    const was = base?.files.get(path);
    const row = was && (await missing(path, was));
    if (row) rows.push(row);
  });
  const arrived = async ({ path, sha }: Content) =>
    to !== null && (await ownersAt(to, path))?.sha === sha;
  await pairMoves({ rows, deleted, added, arrived });
  const listed = cutOff(rows, made);
  for (const row of listed.changes) if (row.seen) row.handle = await issue(row.seen);
  return { ...listed, cut };
}
