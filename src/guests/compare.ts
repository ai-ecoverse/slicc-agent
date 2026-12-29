import { ancestors } from '../dreams/kernel.ts';
import { same, shaOf, type Times, timesOf } from '../files/digest.ts';
import type { KernelFs, KernelStat } from '../kernel/client.ts';
import { basename, dirname } from '../kernel/paths.ts';
import type { KernelUser } from '../kernel/users.ts';
import { changeable, isLinked } from './files.ts';
import { folded, hiddenIn } from './names.ts';

export const MAX_TEXT = 1024 * 1024;
export const MAX_FILE = 25 * 1024 * 1024;
export const MAX_FOUND = 5000;
const AT_ONCE = 8;

export type Blocked =
  | 'link'
  | 'special'
  | 'git'
  | 'name'
  | 'clash'
  | 'large'
  | 'unreadable'
  | 'owner-changed'
  | 'not-copied';

export type Source = { fs: KernelFs; home: string; uid: number; stored?: true; kept?: boolean };

export type FileSeen = {
  sha: string;
  executable: boolean;
  script: boolean;
  plain: boolean;
  size: number;
};

export type Read = FileSeen & { bytes: Uint8Array; text: string | null; mode: number };

export type Found = {
  path: string;
  size: number;
  stat?: KernelStat;
  blocked?: Blocked | undefined;
};

export const codeOf = (error: unknown): unknown => (error as { code?: unknown } | null)?.code;

export const absent = <T>(error: unknown, instead: T): T => {
  if (codeOf(error) === 'ENOENT') return instead;
  throw error;
};

const AWAY = new Set<unknown>(['ENOENT', 'ENOTDIR']);

export const isGone = (error: unknown): boolean => AWAY.has(codeOf(error));

export const awayAs = <T>(error: unknown, instead: T): T => {
  if (isGone(error)) return instead;
  throw error;
};

export const isAway = (fs: Pick<KernelFs, 'lstat'>, path: string): Promise<boolean> =>
  fs.lstat(path).then(
    () => false,
    (error: unknown) => awayAs(error, true)
  );

export async function each<T>(list: readonly T[], work: (item: T) => Promise<void>) {
  let next = 0;
  const line = async () => {
    while (next < list.length) await work(list[next++] as T);
  };
  await Promise.all(Array.from({ length: AT_ONCE }, line));
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function textIn(bytes: Uint8Array): string | null {
  if (bytes.length > MAX_TEXT || bytes.includes(0)) return null;
  try {
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

const modeOf = ({ mode }: KernelStat): number => (mode ?? 0) & 0o7777;

async function seen(bytes: Uint8Array, stat: KernelStat): Promise<Read> {
  const text = textIn(bytes);
  return {
    bytes,
    text,
    mode: modeOf(stat),
    sha: await shaOf(bytes),
    executable: (modeOf(stat) & 0o111) !== 0,
    script: bytes[0] === 0x23 && bytes[1] === 0x21,
    plain: text !== null && !hiddenIn(text),
    size: bytes.length,
  };
}

const kindOf = (
  stat: KernelStat,
  { uid, stored, kept }: Pick<Source, 'uid' | 'stored' | 'kept'>
): Blocked | undefined => {
  if (stat.isSymbolicLink) return 'link';
  const owned = stat.uid === uid || ((stored || kept) && stat.uid === 0);
  if (!stat.isFile || !owned) return 'special';
  return stat.size > MAX_FILE ? 'large' : undefined;
};

export async function readGuests(
  source: Source,
  path: string
): Promise<Read | { blocked: Blocked } | null> {
  const { fs, home } = source;
  const at = `${home}/${path}`;
  try {
    const stat = await fs.lstat(at);
    const blocked = (await fs.realpath(at)) === at ? kindOf(stat, source) : 'link';
    if (blocked) return { blocked };
    const bytes = await fs.readFile(at);
    return bytes.length > MAX_FILE ? { blocked: 'large' } : await seen(bytes, stat);
  } catch (error) {
    return codeOf(error) === 'ENOENT' ? null : { blocked: 'unreadable' };
  }
}

export async function readOwners(fs: KernelFs, path: string): Promise<Read | null> {
  const real = await fs.realpath(path).catch((error: unknown) => absent(error, null));
  if (real === null) return null;
  if (real !== path) throw Object.assign(new Error(`${path} leads to ${real}`), { code: 'ELOOP' });
  const stat = await fs.lstat(path);
  if (stat.size <= MAX_FILE) return seen(await fs.readFile(path), stat);
  const none = await seen(new Uint8Array(), stat);
  return { ...none, sha: `${stat.size} ${Number(stat.mtime)}`, text: null, size: stat.size };
}

const isRead = (got: unknown): got is Read =>
  Boolean(got && typeof got === 'object' && 'bytes' in got);

type Kept = Times & { size: number; seen: FileSeen };

export function remembering() {
  let before = new Map<string, Kept>();
  let now = new Map<string, Kept>();
  return {
    turn() {
      before = now;
      now = new Map();
    },
    async seen<T>(at: string, stat: KernelStat, read: () => Promise<Read | T>) {
      const times = { ...timesOf(stat), size: stat.size };
      const kept = before.get(at);
      if (kept && same(kept, times)) {
        now.set(at, kept);
        return { ...kept.seen, executable: (modeOf(stat) & 0o111) !== 0 };
      }
      const got = await read();
      if (!isRead(got)) return got as Exclude<T, Read>;
      const { sha, executable, script, plain, size } = got;
      const fresh: FileSeen = { sha, executable, script, plain, size };
      now.set(at, { ...times, seen: fresh });
      return fresh;
    },
  };
}

export type Walk = { listed(name: string): boolean; most: number };

export async function walked(
  source: Source,
  { listed, most }: Walk
): Promise<{ found: Found[]; cut: boolean }> {
  const { fs, home } = source;
  const found: Found[] = [];
  let met = 0;
  let level = [''];
  const entry = async (path: string, name: string): Promise<string | undefined> => {
    const stat = await fs
      .lstat(`${home}/${path}`)
      .catch((error: unknown) => absent(error, null))
      .catch(() => void found.push({ path, size: 0, blocked: 'unreadable' }));
    if (!stat) return undefined;
    const { size } = stat;
    if (folded(name) === '.git') found.push({ path, size: 0, blocked: 'git' });
    else if (stat.isDirectory) return path;
    else found.push({ path, size, stat, blocked: kindOf(stat, source) });
    return undefined;
  };
  while (level.length && met < most) {
    const next: string[] = [];
    await each(level, async (dir) => {
      const names = await fs.readdir(dir ? `${home}/${dir}` : home).catch(() => null);
      if (!names) found.push({ path: dir, size: 0, blocked: 'unreadable' });
      for (const name of (names ?? []).filter((one) => dir || listed(one)).sort()) {
        if (++met > most) return;
        const inner = await entry(dir ? `${dir}/${name}` : name, name);
        if (inner) next.push(inner);
      }
    });
    level = next;
  }
  return { found, cut: met > most || level.length > 0 };
}

export async function realTo(fs: KernelFs, path: string): Promise<string | null> {
  const rest: string[] = [];
  for (let at = path; ; at = dirname(at)) {
    const real = await fs.realpath(at).catch((error: unknown) => absent(error, null));
    if (real !== null) return [real === '/' ? '' : real, ...rest].join('/') || '/';
    if (await fs.lstat(at).catch((error: unknown) => absent(error, null))) return null;
    rest.unshift(basename(at));
  }
}

export type Around = { mounts: string; guests: readonly KernelUser[] };

export async function openToOthers(
  fs: KernelFs,
  path: string,
  { mounts, guests }: Around
): Promise<boolean> {
  const loose = changeable(guests);
  for (const folder of [...ancestors(path), path]) {
    if (isLinked(folder, mounts)) return false;
    const stat = await fs.lstat(folder).catch((error: unknown) => absent(error, null));
    if (!stat) return false;
    if (loose(stat)) return true;
  }
  return false;
}

export function landing(fs: KernelFs, into: string) {
  const known = new Map<string, Promise<Map<string, string[]> | null>>();
  const read = async (dir: string) => {
    const names = await fs.readdir(dir).catch((error: unknown) => absent(error, null));
    return names && Map.groupBy(names, folded);
  };
  const listed = (dir: string) => {
    const names = known.get(dir) ?? read(dir);
    known.set(dir, names);
    return names;
  };
  return async (path: string): Promise<'file' | 'free' | 'clash'> => {
    let at = into;
    const names = path.split('/');
    for (const [i, name] of names.entries()) {
      const there = (await listed(at))?.get(folded(name));
      if (!there) return 'free';
      if (there.length > 1 || there[0] !== name) return 'clash';
      at = `${at}/${name}`;
      const stat = await fs.lstat(at);
      if (i < names.length - 1 ? !stat.isDirectory : !stat.isFile) return 'clash';
    }
    return 'file';
  };
}
