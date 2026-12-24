import { MOUNTED, mountOf, mountsIn } from '../dreams/copy.ts';
import { within } from '../dreams/paths.ts';
import type { KernelFs } from '../kernel/client.ts';
import { codeOf, each } from './compare.ts';
import { Refusal } from './folder-types.ts';
import { folded } from './names.ts';

export const NOT_LINKED = "This folder isn't linked right now. Link it again to go on.";
export const INSIDE =
  'Another folder is linked inside this one. Pick that one, or a folder without a linked one in it.';

const AWAY = new Set<unknown>(['ENOENT', 'ENOTDIR']);

export class Relinked extends Refusal {}

export type Origin = {
  source: string | null | undefined;
  then: string;
  files: readonly string[];
  gone(path: string): Promise<boolean>;
};

export const originAt = (source: Origin['source'], then: string): Origin => ({
  source,
  then,
  files: [],
  gone: async () => false,
});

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

export function stillLinked(
  path: string,
  { source, then }: Pick<Origin, 'source' | 'then'>,
  mounts: string
): void {
  const mount = mountOf(path, mounts);
  const needed = source === undefined ? within(path, '/mnt') : source !== null;
  if (mount?.empty || (needed && !mount)) throw new Refusal(NOT_LINKED);
  if (source === undefined || source === (mount?.source ?? null)) return;
  throw new Relinked(
    `A folder was linked here since, and SLICC can't tell whether it's the same one. ${then}`
  );
}

const folderOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/')));

export async function strangeIn(
  fs: Pick<KernelFs, 'readdir'>,
  root: string,
  { files, gone, then }: Pick<Origin, 'files' | 'gone' | 'then'>
): Promise<string | null> {
  const namesIn = (dir: string): Promise<string[] | null> =>
    fs.readdir(dir ? `${root}/${dir}` : root).catch((error: unknown) => {
      if (AWAY.has(codeOf(error))) return null;
      throw error;
    });
  if (!files.length) return null;
  if (!(await namesIn(''))) return `This folder isn't there any more. ${then}`;
  const dirs = [...Map.groupBy(files, folderOf)].sort(([, a], [, b]) => b.length - a.length);
  const missing: string[] = [];
  let there = 0;
  await each(dirs, async ([dir, paths]) => {
    if (2 * there >= files.length) return;
    const names = (await namesIn(dir)) ?? [];
    const known = new Set(names.map(folded));
    for (const path of paths) {
      if (known.has(folded(path.slice(path.lastIndexOf('/') + 1)))) there += 1;
      else missing.push(path);
    }
  });
  if (2 * there >= files.length) return null;
  let of = there;
  for (const path of missing) if (!(await gone(path))) of += 1;
  if (2 * there >= of) return null;
  const [has, had] = [there, of].map((count) => count.toLocaleString('en-US'));
  return `Only ${has} of ${had} files of this copy are in the folder now, so SLICC takes it for another folder. ${then}`;
}
