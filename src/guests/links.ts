import { MOUNTED, mountOf, mountsIn } from '../dreams/copy.ts';
import { within } from '../dreams/paths.ts';
import type { KernelStat } from '../kernel/client.ts';
import { awayAs, each } from './compare.ts';
import { Refusal } from './folder-types.ts';
import type { Target } from './into.ts';
import { folded } from './names.ts';

export const NOT_LINKED = "This folder isn't linked right now. Link it again to go on.";
export const INSIDE =
  'Another folder is linked inside this one. Pick that one, or a folder without a linked one in it.';

export class Relinked extends Refusal {}

export type Origin = {
  source: string | null | undefined;
  inode?: number | null | undefined;
  then: string;
  files: readonly string[];
  gone(path: string): Promise<boolean>;
  moved?(to: Target, there: readonly string[], missing: readonly string[]): Promise<boolean>;
};

export const originAt = (source: Origin['source'], then: string): Origin => ({
  source,
  then,
  files: [],
  gone: async () => false,
});

const OF_DRIVES = 5;
export const NEVER_SEEN = -1;

export function inodeOf({ ino = 0, pathIno }: Pick<KernelStat, 'ino' | 'pathIno'>): number | null {
  const known = !pathIno && Number.isSafeInteger(ino) && ino > OF_DRIVES;
  return known ? ino : null;
}

const relinked = (then: string): Relinked =>
  new Relinked(
    `A folder was linked here since, and SLICC can't tell whether it's the same one. ${then}`
  );

export const isEmpty = (path: string, mounts: string): boolean =>
  mountOf(path, mounts)?.empty === true;

export const sourceOf = (path: string, mounts: string): string | null =>
  mountOf(path, mounts)?.source ?? null;

export const linkedBelow = (path: string, mounts: string): boolean =>
  mountsIn(mounts).some(({ point }) => point !== path && within(point, path));

export const linkedIn = (dirs: readonly string[], mounts: string): string[] =>
  mountsIn(mounts)
    .filter(({ type, empty }) => MOUNTED.has(type) && !empty)
    .map(({ point }) => point)
    .filter((point) => dirs.some((dir) => within(point, dir)));

export const isLinkedOne = (path: string, source: Origin['source']): boolean =>
  source === undefined ? within(path, '/mnt') : source !== null;

export function stillLinked(
  path: string,
  { source, then }: Pick<Origin, 'source' | 'then'>,
  mounts: string
): void {
  const mount = mountOf(path, mounts);
  if (mount?.empty || (!mount && isLinkedOne(path, source))) throw new Refusal(NOT_LINKED);
  if (source === undefined || source === (mount?.source ?? null)) return;
  throw relinked(then);
}

export async function sameFolder(to: Target, origin: Origin): Promise<void> {
  const there = to.inode !== undefined && origin.inode !== undefined;
  if (there && to.inode !== origin.inode) throw relinked(origin.then);
  if (there && to.inode !== null) return;
  const strange = await strangeIn(to, origin);
  if (strange) throw new Refusal(strange);
}

const folderOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/')));

export async function strangeIn(
  to: Target,
  { files, gone, then, moved }: Omit<Origin, 'source'>
): Promise<string | null> {
  const { client, into } = to;
  const namesIn = (dir: string): Promise<string[] | null> =>
    client.fs.readdir(dir ? `${into}/${dir}` : into).catch((error: unknown) => awayAs(error, null));
  if (!files.length) return null;
  if (!(await namesIn(''))) return `This folder isn't there any more. ${then}`;
  const dirs = [...Map.groupBy(files, folderOf)].sort(([, a], [, b]) => b.length - a.length);
  const there: string[] = [];
  const away: string[] = [];
  await each(dirs, async ([dir, paths]) => {
    if (2 * there.length >= files.length) return;
    const names = (await namesIn(dir)) ?? [];
    const known = new Set(names.map(folded));
    for (const path of paths) {
      const name = folded(path.slice(path.lastIndexOf('/') + 1));
      (known.has(name) ? there : away).push(path);
    }
  });
  if (2 * there.length >= files.length) return null;
  const missing: string[] = [];
  for (const path of away) if (!(await gone(path))) missing.push(path);
  const of = there.length + missing.length;
  if (2 * there.length >= of || (await moved?.(to, there, missing))) return null;
  const [has, had] = [there.length, of].map((count) => count.toLocaleString('en-US'));
  return `Only ${has} of ${had} files of this copy are in the folder now, so SLICC takes it for another folder. ${then}`;
}
