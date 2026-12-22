import type { Context } from '@earendil-works/chord/context';
import { quote } from '../kernel/env.ts';
import { type Bundle, run, type Shell } from './kernel.ts';

export const COPIES = '/var/lib/slicc/agent/dreams';
export const MOUNTED = new Set(['fsa', 'hostfs']);
export const NAMED = 5;

export type Copy = { live: string; dir: string; base: string };

export type Manifest = ReadonlyMap<string, string>;

export type Plan = { write: string[]; remove: string[]; kept: string[] };

export type Mount = { type: string; empty: boolean };

export function mountOf(path: string, mounts: string): Mount | null {
  let found: { point: string; mount: Mount } | undefined;
  for (const line of mounts.split('\n')) {
    const [, raw = '', type, options = ''] = line.split(' ');
    if (!type) continue;
    const point = raw.replace(/\\([0-7]{3})/g, (_match, code: string) =>
      String.fromCharCode(Number.parseInt(code, 8))
    );
    const inside = path === point || path.startsWith(point === '/' ? '/' : `${point}/`);
    if (inside && point.length >= (found?.point.length ?? 0))
      found = { point, mount: { type, empty: options.split(',').includes('nomedium') } };
  }
  return found && MOUNTED.has(found.mount.type) ? found.mount : null;
}

export async function mounted(shell: Shell, root: string, context: Context): Promise<Mount | null> {
  const read = await run(shell, 'cat /proc/mounts', context);
  if (read.code !== 0) throw new Error(`the mounts can't be read: ${read.err.trim()}`);
  return mountOf(root, read.out);
}

export function copyOf(bundle: Bundle, live: string): Copy {
  const at = `${COPIES}/${bundle.key}`;
  return { live, dir: `${at}/bundle`, base: `${at}/base` };
}

const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/'));

export function copyScript(bundle: Bundle, copy: Copy): string {
  const [live, dir, base, at] = [copy.live, copy.dir, copy.base, parentOf(copy.dir)].map(quote);
  return [
    'set -e',
    'umask 022',
    'shopt -s dotglob nullglob',
    `rm -rf -- ${at}`,
    `mkdir -p -- ${dir} ${base}`,
    `chmod 700 ${base}`,
    `for entry in ${live}/*; do`,
    '  [ "${entry##*/}" = .git ] && continue',
    `  cp -R -- "$entry" ${base}/`,
    'done',
    `cp -R -- ${base}/. ${dir}/`,
    `chmod -R u+rwX,go+rX -- ${dir}`,
    `chown -hR -- ${quote(`${bundle.user}:${bundle.user}`)} ${dir}`,
  ].join('\n');
}

export function manifestScript(root: string): string {
  return [
    'set -e',
    'shopt -s dotglob globstar nullglob',
    `cd -- ${quote(root)}`,
    'files=()',
    'for path in **/*; do',
    '  case "$path" in .git/*) continue ;; esac',
    '  if [ -f "$path" ] && [ ! -L "$path" ]; then files+=("./$path"); fi',
    'done',
    'if [ "${#files[@]}" -gt 0 ]; then sha256sum -z -- "${files[@]}"; fi',
  ].join('\n');
}

export function manifestOf(text: string): Manifest {
  const found = new Map<string, string>();
  for (const line of text.split('\0')) {
    const match = /^([0-9a-f]{64}) [ *]\.\/([\s\S]+)$/.exec(line);
    if (match) found.set(match[2] as string, match[1] as string);
  }
  return found;
}

export function planOf(base: Manifest, copy: Manifest, live: Manifest): Plan {
  const plan: Plan = { write: [], remove: [], kept: [] };
  for (const path of [...new Set([...base.keys(), ...copy.keys()])].sort()) {
    const [was, now, there] = [base.get(path), copy.get(path), live.get(path)];
    if (now === was || now === there) continue;
    if (there !== was) plan.kept.push(path);
    else if (now === undefined) plan.remove.push(path);
    else plan.write.push(path);
  }
  return plan;
}

export function applyScript(copy: Copy, plan: Plan): string {
  const inside = (path: string) => quote(`${copy.live}/${path}`);
  const guard = (path: string) => [
    `safe ${quote(parentOf(`${copy.live}/${path}`))}`,
    `[ ! -L ${inside(path)} ]`,
  ];
  return [
    'set -e',
    'umask 022',
    `root=$(realpath -e -- ${quote(copy.live)})`,
    'safe() { case "$(realpath -m -- "$1")/" in "$root"/*) ;; *) echo "$1 leaves $root" >&2; return 1 ;; esac; }',
    ...plan.write.flatMap((path) => [
      ...guard(path),
      `mkdir -p -- ${quote(parentOf(`${copy.live}/${path}`))}`,
      `cp -- ${quote(`${copy.dir}/${path}`)} ${inside(path)}`,
    ]),
    ...plan.remove.flatMap((path) => [...guard(path), `rm -f -- ${inside(path)}`]),
  ].join('\n');
}

export function keptNote(live: string, kept: readonly string[]): string | null {
  if (!kept.length) return null;
  const more = kept.length > NAMED ? ` and ${kept.length - NAMED} more` : '';
  return `Kept as changed in ${live} during the dream: ${kept.slice(0, NAMED).join(', ')}${more}. The next dream files these turns again.`;
}

async function manifest(shell: Shell, root: string, context: Context): Promise<Manifest> {
  const read = await run(shell, manifestScript(root), context);
  if (read.code !== 0) throw new Error(`${root} can't be read: ${read.err.trim()}`);
  return manifestOf(read.out);
}

export async function makeCopy(
  shell: Shell,
  bundle: Bundle,
  live: string,
  context: Context
): Promise<Copy> {
  const copy = copyOf(bundle, live);
  const made = await run(shell, copyScript(bundle, copy), context);
  if (made.code !== 0) throw new Error(`${live} couldn't be copied: ${made.err.trim()}`);
  return copy;
}

export async function writeBack(shell: Shell, copy: Copy, context: Context): Promise<string[]> {
  const left = await run(shell, `test -d ${quote(copy.base)}`, context);
  if (left.code !== 0) return [];
  const base = await manifest(shell, copy.base, context);
  const plan = planOf(
    base,
    await manifest(shell, copy.dir, context),
    await manifest(shell, copy.live, context)
  );
  if (plan.write.length || plan.remove.length) {
    const wrote = await run(shell, applyScript(copy, plan), context);
    if (wrote.code !== 0) throw new Error(`${copy.live} couldn't be written: ${wrote.err.trim()}`);
  }
  return plan.kept;
}

export async function dropCopy(shell: Shell, copy: Copy, context: Context): Promise<void> {
  await run(shell, `rm -rf -- ${quote(parentOf(copy.dir))}`, context);
}
