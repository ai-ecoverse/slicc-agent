import type { Context } from '@earendil-works/chord/context';
import { PACKAGE_ROOTS, piPackages, type RoleFiles } from '../roles/roles.ts';

export const PNPM_HOME = '/usr/local/share/pnpm';
const PNPM_LINK = /^[0-9a-f]{64}$/;

export interface ExtensionPackage {
  name: string;
  dir: string;
  entries: string[];
}

export interface Problem {
  path: string;
  message: string;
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

function parsed(manifest: string): { name?: unknown; pi?: { extensions?: unknown } } {
  try {
    return JSON.parse(manifest) as { name?: unknown; pi?: { extensions?: unknown } };
  } catch {
    return {};
  }
}

async function entryOf(files: RoleFiles, path: string, context: Context) {
  for (const candidate of [path, `${path}/index.js`, `${path}/index.mjs`, `${path}/index.ts`])
    if ((await files.readTextFile(candidate, context)).ok) return candidate;
  return undefined;
}

export async function extensionPackages(
  files: RoleFiles,
  roots: readonly string[],
  context: Context
): Promise<{ packages: ExtensionPackage[]; problems: Problem[] }> {
  const found = await piPackages(files, roots, context);
  const packages: ExtensionPackage[] = [];
  const problems: Problem[] = [];
  for (const { dir, manifest } of found.packages) {
    const { name, pi } = parsed(manifest);
    const value = pi?.extensions;
    const paths = (Array.isArray(value) ? value : typeof value === 'string' ? [value] : []).filter(
      (path): path is string => typeof path === 'string'
    );
    const entries: string[] = [];
    for (const path of paths) {
      const full = `${dir}/${path.replace(/^\.\//, '').replace(/\/$/, '')}`;
      const entry = await entryOf(files, full, context);
      if (entry) entries.push(entry);
      else problems.push({ path: full, message: `extension entry ${path} doesn't exist` });
    }
    if (entries.length)
      packages.push({
        name: typeof name === 'string' && name ? name : dir.slice(dir.lastIndexOf('/') + 1),
        dir,
        entries,
      });
  }
  return { packages, problems };
}
