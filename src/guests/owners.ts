import type { KernelFs, KernelStat } from '../kernel/client.ts';
import { codeOf } from './compare.ts';

export const MAX_SIZE = 10 * 1024 * 1024;

const foldersOf = (path: string): string[] =>
  path
    .split('/')
    .slice(0, -1)
    .map((_name, at, all) => all.slice(0, at + 1).join('/'));

export type OwnersStat = { turned: string } | { stat: KernelStat };

export function ownersFiles(fs: KernelFs, root: string) {
  const known = new Map<string, Promise<boolean>>();
  const straight = (folder: string): Promise<boolean> => {
    const at = `${root}/${folder}`;
    const found =
      known.get(folder) ??
      fs.realpath(at).then(
        (real) => real === at,
        (error: unknown) => codeOf(error) === 'ENOENT'
      );
    known.set(folder, found);
    return found;
  };
  const turnedAt = async (path: string): Promise<string | undefined> => {
    for (const folder of foldersOf(path)) if (!(await straight(folder))) return folder;
    return undefined;
  };
  return {
    async lstat(path: string): Promise<OwnersStat> {
      const turned = await turnedAt(path);
      return turned === undefined ? { stat: await fs.lstat(`${root}/${path}`) } : { turned };
    },
    async read(path: string): Promise<Uint8Array | null> {
      const at = `${root}/${path}`;
      if ((await fs.realpath(at)) !== at) return null;
      const { isFile, size } = await fs.lstat(at);
      if (!isFile || size > MAX_SIZE) return null;
      const bytes = await fs.readFile(at);
      return bytes.length > MAX_SIZE ? null : bytes;
    },
    readlink: async (path: string): Promise<string | undefined> => fs.readlink?.(`${root}/${path}`),
  };
}

export type OwnersFiles = ReturnType<typeof ownersFiles>;
