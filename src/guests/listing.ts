import type { Context } from '@earendil-works/chord/context';
import { INSTALL_GIT } from '../changes/git.ts';
import { type Repo, reposOf } from '../changes/repo.ts';
import { within } from '../dreams/paths.ts';
import type { KernelClient, KernelFs } from '../kernel/client.ts';
import { SliccKernelEnv } from '../kernel/env.ts';
import { dirname } from '../kernel/paths.ts';
import { each } from './compare.ts';
import { Refusal } from './folder-types.ts';
import { folded } from './names.ts';
import { credentialsIn, namedSecret } from './suspects.ts';

export type Why = 'secret' | 'link' | 'large' | 'special' | 'hidden' | 'repository' | 'unreadable';

export type Left = { path: string; why: Why };

export type Listing = {
  files: string[];
  ignored: string[];
  folders: string[];
  skipped: number;
  left: Left[];
};

export const MAX_COPIED = 20_000;

const GIT_FAILED =
  "Git couldn't list the files of this folder, so SLICC can't tell which ones it ignores. Try `git status` there first.";
const NO_GIT = `This folder is a git repository, and SLICC needs git to know which files it ignores, but ${INSTALL_GIT}, then try again.`;
export const TOO_MANY = `This folder has more than ${MAX_COPIED.toLocaleString('en-US')} files. Pick a smaller one.`;

const ENVIRONMENT = 'pyvenv.cfg';

const isGit = (name: string): boolean => folded(name) === '.git';

const isInstalled = (name: string): boolean => folded(name) === 'node_modules';

const topOf = (root: string): string => root.split('/').slice(0, 3).join('/');

async function inRepository(fs: KernelFs, root: string): Promise<boolean> {
  const top = topOf(root);
  for (let at = root; within(at, top); at = dirname(at))
    if ((await fs.readdir(at)).some(isGit)) return true;
  return false;
}

async function repositoryAt(client: KernelClient, root: string, home: string, context: Context) {
  const env = new SliccKernelEnv(client, { cwd: '/' });
  const users = { users: true, homeOf: () => home, envFor: async () => env };
  const repos = reposOf(env, users);
  const repo = await repos.open(root, context);
  if (repo) return repo;
  throw new Refusal((await repos.hasGit([home], context)) ? GIT_FAILED : NO_GIT);
}

async function named(repo: Repo, args: readonly string[], context: Context): Promise<string[]> {
  const ran = await repo.git(['ls-files', '-z', '--exclude-standard', ...args], context);
  if (ran.code !== 0) throw new Refusal(GIT_FAILED);
  return [...new Set(ran.out.split('\0').filter(Boolean))];
}

const isFolder = (path: string): boolean => path.endsWith('/');

const folderAt = (path: string): string => path.slice(0, -1);

async function withGit(repo: Repo, context: Context): Promise<Listing> {
  const all = await named(repo, ['--cached', '--others'], context);
  const ignored = await named(repo, ['--others', '--ignored', '--directory'], context);
  return {
    files: all.filter((path) => !isFolder(path)),
    ignored: ignored.filter((path) => !isFolder(path)),
    folders: ignored.filter(isFolder).map(folderAt),
    skipped: 0,
    left: all.filter(isFolder).map((path) => ({ path: folderAt(path), why: 'repository' })),
  };
}

async function withoutGit(fs: KernelFs, root: string, signal?: AbortSignal): Promise<Listing> {
  const found: Listing = { files: [], ignored: [], folders: [], skipped: 0, left: [] };
  let level = [''];
  const entry = async (dir: string, name: string): Promise<string | undefined> => {
    const path = dir ? `${dir}/${name}` : name;
    const { isDirectory } = await fs.lstat(`${root}/${path}`);
    if (isInstalled(name)) found.skipped += 1;
    else if (name.startsWith('.') && (isDirectory || !namedSecret(name)))
      found.left.push({ path, why: credentialsIn(path) === undefined ? 'hidden' : 'secret' });
    else if (isDirectory) return path;
    else found.files.push(path);
    return undefined;
  };
  while (level.length) {
    const next: string[] = [];
    await each(level, async (dir) => {
      signal?.throwIfAborted();
      const names = await fs.readdir(dir ? `${root}/${dir}` : root).catch(() => null);
      if (!names) found.left.push({ path: dir, why: 'unreadable' });
      else if (dir && names.includes(ENVIRONMENT)) found.skipped += 1;
      else if (names.some(isGit)) found.left.push({ path: dir, why: 'repository' });
      else
        for (const name of names) {
          const inner = await entry(dir, name);
          if (inner) next.push(inner);
        }
      if (found.files.length > MAX_COPIED) throw new Refusal(TOO_MANY);
    });
    level = next;
  }
  return found;
}

const folderOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/')));

function installedIn(folder: string): string | undefined {
  const names = folder.split('/');
  const at = names.findIndex(isInstalled);
  return at < 0 ? undefined : names.slice(0, at + 1).join('/');
}

function sorted({ files, ignored, folders, skipped, left }: Listing): Listing {
  const installed = new Set<string>();
  const credentials = new Set<string>();
  const open = (folder: string): boolean => {
    const secret = credentialsIn(folder);
    if (secret !== undefined) credentials.add(secret);
    return secret === undefined;
  };
  const environments = files
    .filter((path) => path.endsWith(`/${ENVIRONMENT}`))
    .map((path) => path.slice(0, -ENVIRONMENT.length - 1));
  const plain = files.filter((path) => {
    if (!open(folderOf(path))) return false;
    const packages =
      installedIn(folderOf(path)) ?? environments.find((folder) => within(path, folder));
    if (packages !== undefined) installed.add(packages);
    return packages === undefined;
  });
  const others = ignored.filter((path) => open(folderOf(path)));
  const counted = folders.filter(open);
  return {
    files: plain,
    ignored: others,
    folders: [],
    skipped: skipped + installed.size + counted.length,
    left: [...left, ...[...credentials].map((path): Left => ({ path, why: 'secret' }))],
  };
}

export async function listed(
  client: KernelClient,
  root: string,
  home: string,
  context: Context
): Promise<Listing> {
  const { fs } = client;
  const repo = (await inRepository(fs, root))
    ? await repositoryAt(client, root, home, context)
    : null;
  const found = sorted(
    repo ? await withGit(repo, context) : await withoutGit(fs, root, context.abortSignal)
  );
  if (found.files.length > MAX_COPIED) throw new Refusal(TOO_MANY);
  return found;
}
