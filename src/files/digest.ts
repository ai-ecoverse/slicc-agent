import type { KernelFs, KernelStat } from '../kernel/client.ts';

export interface Part {
  rel: string;
  path: string;
  sha: string;
  size: number;
  changed: number;
  modified: number;
}

export interface Looked {
  parts: Part[];
  links: number;
}

export const PARTS_READ = 500;
export const BYTES_READ = 8 * 1024 * 1024;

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

export const timesOf = (stat: KernelStat) => {
  const modified = Number(stat.mtime);
  return { modified, changed: Number(stat.ctime ?? modified) };
};

type Fs = Pick<KernelFs, 'lstat' | 'stat' | 'readFile' | 'readdir' | 'realpath'>;

type Kept = { changed: number; modified: number; size: number; sha: string };

export function looker(fs: Fs) {
  const cache = new Map<string, Kept>();
  const linked = async (path: string): Promise<number> => {
    let latest = 0;
    for (let at = path; at !== '/' && at; at = at.slice(0, at.lastIndexOf('/')) || '/') {
      const stat = await fs.lstat(at).catch(() => undefined);
      if (stat?.isSymbolicLink) latest = Math.max(latest, timesOf(stat).changed);
    }
    return latest;
  };
  const partOf = async (
    path: string,
    rel: string,
    read: boolean,
    given?: Uint8Array
  ): Promise<Part> => {
    const real = await fs.realpath(path);
    const stat = await fs.stat(real);
    const times = timesOf(stat);
    const kept = cache.get(real);
    const same =
      kept?.changed === times.changed &&
      kept.modified === times.modified &&
      kept.size === stat.size;
    const sha = given
      ? await shaOf(given)
      : !read
        ? `unread:${stat.size}:${times.changed}`
        : same
          ? kept.sha
          : await shaOf(await fs.readFile(real));
    if (read || given) cache.set(real, { ...times, size: stat.size, sha });
    return { rel, path: real, sha, size: stat.size, ...times };
  };
  return {
    async file(path: string, bytes?: Uint8Array): Promise<Looked> {
      return { parts: [await partOf(path, '', true, bytes)], links: await linked(path) };
    },
    async folder(dir: string): Promise<Looked> {
      const parts: Part[] = [];
      const visited = new Set<string>();
      let links = await linked(dir);
      let bytes = 0;
      const walk = async (at: string, rel: string): Promise<void> => {
        const real = await fs.realpath(at);
        if (visited.has(real)) return;
        visited.add(real);
        for (const name of (await fs.readdir(at)).sort()) {
          const path = `${at}/${name}`;
          const inner = rel ? `${rel}/${name}` : name;
          const own = await fs.lstat(path).catch(() => undefined);
          if (own?.isSymbolicLink) links = Math.max(links, timesOf(own).changed);
          const stat = await fs.stat(path).catch(() => undefined);
          if (stat?.isDirectory) await walk(path, inner);
          if (!stat?.isFile) continue;
          bytes += stat.size;
          parts.push(await partOf(path, inner, parts.length < PARTS_READ && bytes <= BYTES_READ));
        }
      };
      await walk(dir, '');
      return { parts, links };
    },
  };
}
