import type { Context } from '@earendil-works/chord/context';
import { PACKAGE_ROOTS, piPackages, type RoleFiles } from '../roles/roles.ts';
import { located, type Source } from './load.ts';

export const PNPM_HOME = '/usr/local/share/pnpm';
const PNPM_LINK = /^[0-9a-f]{64}$/;

export interface Problem {
  path: string;
  message: string;
  loaded?: boolean;
}

async function folders(files: RoleFiles, path: string, context: Context): Promise<string[]> {
  const listed = await files.listDir(path, context);
  if (!listed.ok) return [];
  return listed.value
    .filter((entry) => entry.kind === 'directory' || entry.kind === 'symlink')
    .map((entry) => entry.name)
    .sort();
}

export async function globalRoots(
  files: RoleFiles,
  home: string,
  context: Context
): Promise<string[]> {
  const roots: string[] = [];
  for (const layout of await folders(files, `${home}/global`, context)) {
    const base = `${home}/global/${layout}`;
    const projects = await folders(files, base, context);
    if (projects.includes('node_modules')) roots.push(`${base}/node_modules`);
    for (const id of projects)
      if (id !== 'node_modules' && !PNPM_LINK.test(id))
        if ((await folders(files, `${base}/${id}`, context)).includes('node_modules'))
          roots.push(`${base}/${id}/node_modules`);
  }
  return roots;
}

export async function extensionRoots(files: RoleFiles, context: Context): Promise<string[]> {
  return [...PACKAGE_ROOTS, ...(await globalRoots(files, PNPM_HOME, context))];
}

type Manifest = { name?: unknown; version?: unknown; pi?: { extensions?: unknown } };

function parsed(manifest: string): Manifest {
  try {
    return JSON.parse(manifest) as Manifest;
  } catch {
    return {};
  }
}

function extensionPaths(manifest: string): string[] {
  const value = parsed(manifest).pi?.extensions;
  return (Array.isArray(value) ? value : typeof value === 'string' ? [value] : []).filter(
    (path): path is string => typeof path === 'string'
  );
}

export async function extensionPackages(
  files: RoleFiles,
  roots: readonly string[],
  context: Context
): Promise<{ packages: Source[]; problems: Problem[] }> {
  const found = await piPackages(files, roots, context);
  const packages: Source[] = [];
  const problems: Problem[] = found.skipped
    .filter(({ manifest }) => extensionPaths(manifest).length)
    .map(({ path, name, earlier }) => ({
      path,
      message: `package "${name}" is already installed at ${earlier}, so this copy's extensions are ignored`,
    }));
  for (const { dir, manifest } of found.packages) {
    const { name, version } = parsed(manifest);
    const paths = extensionPaths(manifest);
    const entries: string[] = [];
    for (const path of paths) {
      const full = `${dir}/${path.replace(/^\.\//, '').replace(/\/$/, '')}`;
      const entry = await located(files, full, context);
      if (entry) entries.push(entry.path);
      else problems.push({ path: full, message: `extension entry ${path} doesn't exist` });
    }
    if (entries.length)
      packages.push({
        name: typeof name === 'string' && name ? name : dir.slice(dir.lastIndexOf('/') + 1),
        version: typeof version === 'string' ? version : '0.0.0',
        dir,
        manifest,
        entries,
      });
  }
  return { packages, problems };
}
