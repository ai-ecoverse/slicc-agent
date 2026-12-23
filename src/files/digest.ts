import type { KernelFs, KernelStat } from '../kernel/client.ts';
import type { Uids } from './around.ts';

export interface Times {
  changed: number | undefined;
  modified: number;
}

export interface Part extends Times {
  rel: string;
  path: string;
  sha: string;
  size: number;
}

export interface Placed {
  links: number;
  moved: number[];
  loose: boolean;
  uids: Uids;
}

export interface Looked extends Placed {
  kind: 'file' | 'folder';
  parts: Part[];
  turned: number;
}

export const PARTS_READ = 500;
export const BYTES_READ = 8 * 1024 * 1024;
export const MAIN = 'SKILL.md';
const GIT = '.git';

export const inGit = (rel: string): boolean => rel.split('/').includes(GIT);

const encoder = new TextEncoder();

export async function shaOf(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function digestOf(parts: readonly Pick<Part, 'rel' | 'sha'>[]): Promise<string> {
  const listed = parts
    .map(({ rel, sha }) => [rel, sha] as const)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return `sha256:${await shaOf(encoder.encode(JSON.stringify(listed)))}`;
}

export const timesOf = (stat: KernelStat): Times => ({
  modified: Number(stat.mtime),
  changed: stat.ctime === undefined || stat.dev !== undefined ? undefined : Number(stat.ctime),
});

const SHARED = 0o022;

function placing() {
  const uids = new Set<number>();
  let anyone = false;
  const placed = { links: 0, moved: [] as number[], loose: false };
  return {
    placed,
    see(stat: KernelStat, inside: boolean) {
      if (stat.uid === undefined) anyone = true;
      else uids.add(stat.uid);
      const { changed, modified } = timesOf(stat);
      if (changed === undefined) placed.loose = true;
      const time = changed ?? modified;
      if (stat.isSymbolicLink) placed.links = Math.max(placed.links, time);
      else if (((stat.mode ?? 0) & SHARED) !== 0) anyone = true;
      if (stat.isDirectory && inside) placed.moved.push(time);
    },
    done: (): Placed => ({ ...placed, uids: anyone ? null : [...uids] }),
  };
}

type Placing = ReturnType<typeof placing>;

type Fs = Pick<KernelFs, 'lstat' | 'stat' | 'readFile' | 'readdir' | 'realpath'>;

type Kept = Times & { size: number; sha: string };

export const same = (a: Times & { size: number }, b: Times & { size: number }): boolean =>
  a.changed !== undefined &&
  a.changed === b.changed &&
  a.modified === b.modified &&
  a.size === b.size;

export function looker(fs: Fs) {
  const cache = new Map<string, Kept>();
  const climb = async (place: Placing, path: string) => {
    const names = path.split('/').slice(1);
    const home = names.length > 2 ? 2 : names.length - 1;
    for (let depth = names.length; depth >= home; depth--) {
      const at = `/${names.slice(0, depth).join('/')}`;
      const stat = await fs.lstat(at).catch(() => undefined);
      if (stat) place.see(stat, depth > home);
    }
  };
  const placeAt = async (path: string) => {
    const place = placing();
    await climb(place, path);
    const real = await fs.realpath(path).catch(() => path);
    if (real !== path) await climb(place, real);
    return place;
  };
  const sized = async (real: string) => {
    const stat = await fs.stat(real);
    return { ...timesOf(stat), size: stat.size };
  };
  const partOf = async (
    path: string,
    rel: string,
    read: boolean,
    given?: Uint8Array
  ): Promise<Part> => {
    const real = await fs.realpath(path);
    const before = await sized(real);
    if (given) return { rel, path: real, ...before, sha: await shaOf(given) };
    if (!read && before.changed !== undefined)
      return { rel, path: real, ...before, sha: `unread:${before.size}:${before.changed}` };
    const kept = cache.get(real);
    if (kept && same(kept, before)) return { rel, path: real, ...kept };
    const sha = await shaOf(await fs.readFile(real));
    const after = await sized(real);
    if (same(before, after)) cache.set(real, { ...after, sha });
    return { rel, path: real, ...after, sha };
  };
  return {
    async place(path: string): Promise<Placed> {
      return (await placeAt(path)).done();
    },
    times: async (path: string): Promise<Times | undefined> =>
      fs.stat(path).then(timesOf, () => undefined),
    async file(path: string, bytes?: Uint8Array): Promise<Looked> {
      const place = await placeAt(path);
      const parts = [await partOf(path, '', true, bytes)];
      return { kind: 'file', parts, turned: 0, ...place.done() };
    },
    async folder(dir: string): Promise<Looked> {
      const parts: Part[] = [];
      const visited = new Set<string>();
      const place = await placeAt(dir);
      let bytes = 0;
      let turned = 0;
      const one = async (path: string, rel: string): Promise<void> => {
        const own = await fs.lstat(path).catch(() => undefined);
        if (own) place.see(own, true);
        if (own?.isSymbolicLink) await climb(place, await fs.realpath(path).catch(() => path));
        const stat = await fs.stat(path).catch(() => undefined);
        if (stat?.isDirectory) await walk(path, `${rel}/`);
        if (!stat?.isFile) return;
        bytes += stat.size;
        const within = parts.length < PARTS_READ && bytes <= BYTES_READ;
        parts.push(await partOf(path, rel, rel === MAIN || within));
      };
      const walk = async (at: string, rel: string): Promise<void> => {
        const real = await fs.realpath(at);
        if (visited.has(real)) return;
        visited.add(real);
        turned = Math.max(turned, timesOf(await fs.stat(real)).changed ?? 0);
        const names = (await fs.readdir(at)).filter((name) => name !== GIT).sort();
        for (const name of names) await one(`${at}/${name}`, rel + name);
      };
      await walk(dir, '');
      return { kind: 'folder', parts, turned, ...place.done() };
    },
  };
}
