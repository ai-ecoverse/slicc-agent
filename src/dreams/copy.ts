import type { Context } from '@earendil-works/chord/context';
import { quote } from '../kernel/env.ts';
import { type Bundle, run, type Shell } from './kernel.ts';

export const COPIES = '/var/lib/slicc/agent/dreams';
export const MOUNTED = new Set(['fsa', 'hostfs']);
export const NAMED = 5;
export const COPY_SECONDS = 900;

export type From = { live: string; source: string; owner: string };

type Places = { dir: string; base: string; ready: string };

export type Copy = Omit<From, 'owner'> & { owner?: string } & Places;

export type Tree = { files: Map<string, string>; dirs: Set<string>; others: Set<string> };

export type Plan = {
  write: string[];
  remove: string[];
  swap: { remove: string[]; dirs: string[]; write: string[] };
  kept: string[];
};

export type Mount = { type: string; source: string; empty: boolean };

export function mountOf(path: string, mounts: string): Mount | null {
  let found: { point: string; mount: Mount } | undefined;
  for (const line of mounts.split('\n')) {
    const [source = '', raw = '', type, options = ''] = line.split(' ');
    if (!type) continue;
    const point = raw.replace(/\\([0-7]{3})/g, (_match, code: string) =>
      String.fromCharCode(Number.parseInt(code, 8))
    );
    const inside = path === point || path.startsWith(point === '/' ? '/' : `${point}/`);
    if (inside && point.length >= (found?.point.length ?? 0))
      found = { point, mount: { type, source, empty: options.split(',').includes('nomedium') } };
  }
  return found && MOUNTED.has(found.mount.type) ? found.mount : null;
}

export async function mounted(shell: Shell, root: string, context: Context): Promise<Mount | null> {
  const read = await run(shell, 'cat /proc/mounts', context);
  if (read.code !== 0) throw new Error(`the mounts can't be read: ${read.err.trim()}`);
  return mountOf(root, read.out);
}

const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/'));

export function copyOf(bundle: Bundle, from: From): From & Places {
  const at = `${COPIES}/${bundle.key}`;
  return { ...from, dir: `${at}/bundle`, base: `${at}/base`, ready: `${at}/ready` };
}

const lockOf = (copy: Copy) => `${parentOf(copy.dir)}.pid`;

const waited = (copy: Copy) => [
  `lock=${quote(lockOf(copy))}`,
  'for ((tries = 0; ; tries++)); do',
  '  other=$(cat -- "$lock" 2>/dev/null) || break',
  '  [ -n "$other" ] && [ "$other" != $$ ] && [ -r "/proc/$other/cmdline" ] || break',
  '  [[ "$(tr "\\0" " " < "/proc/$other/cmdline" 2>/dev/null)" == *"$lock"* ]] || break',
  '  [ "$tries" -lt 900 ] || { echo "an earlier dream is still at it" >&2; exit 1; }',
  '  sleep 0.1',
  'done',
];

const claimed = 'echo $$ > "$lock"';

const dropped = (copy: Copy) =>
  `rm -f -- ${quote(copy.ready)} && rm -rf -- ${quote(parentOf(copy.dir))}`;

function fillScript(copy: From & Places): string {
  const [live, base, at] = [copy.live, copy.base, parentOf(copy.base)].map(quote);
  const script = [
    ...WALK,
    'umask 077',
    `cd -- ${live}`,
    `for path in *; do skip "$path" || cp -R -- "$path" ${base}/ 2>/dev/null || :; done`,
    `chmod -R u+rwX -- ${base}`,
    `for path in **/*; do skip "$path" || [ -w "$path" ] || [ -L "$path" ] || chmod -f a-w -- ${base}/"$path" || :; done`,
  ];
  return [
    `chown -- ${quote(copy.owner)} ${base} && chmod 711 ${at}`,
    `sudo -u ${quote(copy.owner)} -- bash -c ${quote(script.join('\n'))}`,
    `chmod 700 ${at} && chown -hR -- root:root ${base}`,
  ].join('\n');
}

export function copyScript(bundle: Bundle, copy: From & Places): string {
  const [dir, base, at] = [copy.dir, copy.base, parentOf(copy.dir)].map(quote);
  return [
    'set -e',
    'shopt -s dotglob nullglob',
    ...waited(copy),
    `(umask 022 && mkdir -p -- ${quote(COPIES)})`,
    claimed,
    dropped(copy),
    'umask 077',
    `mkdir -- ${at} ${dir} ${base}`,
    fillScript(copy),
    `cp -R -- ${base}/. ${dir}/`,
    `chmod -R g+rX,g-w,o-rwx -- ${dir}`,
    `chown -hR -- ${quote(`${bundle.user}:${bundle.user}`)} ${dir}`,
    `: > ${quote(copy.ready)}`,
    `chgrp -- ${quote(bundle.user)} ${at}`,
    `chmod 710 ${at}`,
  ].join('\n');
}

export function sealScript(copy: Copy): string {
  const [at, dir] = [parentOf(copy.dir), copy.dir].map(quote);
  const lent = copy.owner
    ? `chmod -R u+rwX -- ${dir} && chown -hR -- ${quote(copy.owner)} ${dir} && chmod 711 ${at}`
    : '';
  return [
    'set -e',
    ...waited(copy),
    `[ -e ${quote(copy.ready)} ] || { echo "its copy is gone" >&2; exit 1; }`,
    `chmod 700 ${at}`,
    `chown -hR -- root:root ${at}`,
    lent,
  ].join('\n');
}

const WALK = [
  'set -e',
  'shopt -s dotglob globstar nullglob',
  'skip() { case "$1" in .git|.git/*) return 0 ;; *) return 1 ;; esac; }',
];

export function treeScript(root: string, paths = '**/*'): string {
  return [
    ...WALK,
    `cd -- ${quote(root)}`,
    'files=()',
    `for path in ${paths}; do`,
    '  if skip "$path"; then continue; fi',
    '  if [ -L "$path" ]; then printf \'other ./%s\\0\' "$path"',
    '  elif [ -f "$path" ]; then files+=("./$path")',
    '  elif [ -d "$path" ]; then printf \'dir ./%s\\0\' "$path"',
    '  elif [ -e "$path" ]; then printf \'other ./%s\\0\' "$path"; fi',
    'done',
    'for ((at = 0; at < ${#files[@]}; at += 500)); do sha256sum -z -- "${files[@]:at:500}"; done',
  ].join('\n');
}

export function treeOf(text: string): Tree {
  const tree: Tree = { files: new Map(), dirs: new Set(), others: new Set() };
  for (const line of text.split('\0')) {
    const [, kind = '', path = ''] = /^(\S+) [ *]?\.\/([\s\S]+)$/.exec(line) ?? [];
    if (kind === 'dir') tree.dirs.add(path);
    else if (kind === 'other') tree.others.add(path);
    else if (kind) tree.files.set(path, kind);
  }
  return tree;
}

const folded = (path: string) => path.normalize('NFC').toLowerCase();

const under = (path: string, dir: string) => path.startsWith(`${dir}/`);

type Way = { files: string[]; dirs: string[]; blocked: boolean };

function inTheWay(path: string, base: Tree, live: Tree): Way {
  const own = folded(path);
  const files = [...live.files.keys()].filter((other) => {
    const name = folded(other);
    if (name === own) return other !== path && !live.files.has(path);
    return under(name, own) || under(own, name);
  });
  const dirs = [...live.dirs].filter((dir) => folded(dir) === own || under(folded(dir), own));
  const blocked =
    dirs.some((dir) => !base.dirs.has(dir)) ||
    [...live.others].some((other) => {
      const name = folded(other);
      return name === own || under(name, own) || under(own, name);
    });
  return { files, dirs, blocked };
}

function changesOf(base: Tree, copy: Tree, live: Tree) {
  const [write, remove, kept] = [new Set<string>(), new Set<string>(), new Set<string>()];
  for (const path of [...new Set([...base.files.keys(), ...copy.files.keys()])].sort()) {
    const [was, now, there] = [base, copy, live].map((tree) => tree.files.get(path));
    if (now === was || now === there) continue;
    if (there !== was) kept.add(path);
    else (now === undefined ? remove : write).add(path);
  }
  return { write, remove, kept };
}

export function planOf(base: Tree, copy: Tree, live: Tree): Plan {
  const { write, remove, kept } = changesOf(base, copy, live);
  const ways = new Map([...write].map((path) => [path, inTheWay(path, base, live)] as const));
  const names = new Map<string, string>();
  for (const [path, way] of ways) {
    const first = names.get(folded(path));
    if (first !== undefined && !(live.files.has(path) && live.files.has(first))) way.blocked = true;
    names.set(folded(path), path);
  }
  for (let settled = false; !settled; ) {
    settled = true;
    for (const [path, way] of ways) {
      if (!way.blocked && way.files.every((other) => remove.has(other))) continue;
      settled = false;
      ways.delete(path);
      kept.add(path);
      for (const other of way.files) if (remove.delete(other)) kept.add(other);
    }
  }
  const swaps = [...ways].filter(([, way]) => way.files.length || way.dirs.length);
  const first = new Set(swaps.flatMap(([, way]) => way.files));
  const swapped = new Set(swaps.map(([path]) => path));
  const deepest = (a: string, b: string) => b.split('/').length - a.split('/').length;
  return {
    write: [...ways.keys()].filter((path) => !swapped.has(path)),
    remove: [...remove].filter((path) => !first.has(path)),
    swap: {
      remove: [...first],
      dirs: [...new Set(swaps.flatMap(([, way]) => way.dirs))].sort(deepest),
      write: [...swapped],
    },
    kept: [...kept].sort(),
  };
}

const BATCH = 200;
const SCRIPT_SIZE = 100_000;

function packed(texts: readonly string[], between: string, most = Number.POSITIVE_INFINITY) {
  const packs: string[][] = [];
  let size = 0;
  for (const text of texts) {
    size += text.length + 1;
    const last = packs.at(-1);
    if (last && size <= SCRIPT_SIZE && last.length < most) last.push(text);
    else {
      packs.push([text]);
      size = text.length + 1;
    }
  }
  return packs.map((pack) => pack.join(between));
}

const batched = (paths: readonly string[], line: (some: string) => string) =>
  packed(paths.map(quote), ' ', BATCH).map(line);

const touchedBy = ({ write, remove, swap }: Plan) => [
  ...write,
  ...remove,
  ...swap.remove,
  ...swap.dirs,
  ...swap.write,
];

export function updated(live: Tree, paths: readonly string[], now: Tree): Tree {
  const gone = new Set(paths);
  const left = (known: Iterable<string>) => [...known].filter((path) => !gone.has(path));
  return {
    files: new Map([...[...live.files].filter(([path]) => !gone.has(path)), ...now.files]),
    dirs: new Set([...left(live.dirs), ...now.dirs]),
    others: new Set([...left(live.others), ...now.others]),
  };
}

export function applyScripts(copy: Copy, plan: Plan): string[] {
  const inside = (path: string) => `${copy.live}/${path}`;
  const parents = (paths: readonly string[]) => [
    ...new Set(paths.map((path) => parentOf(inside(path)))),
  ];
  const { swap } = plan;
  const touched = touchedBy(plan);
  const writes = (paths: readonly string[]) => [
    ...batched(parents(paths), (some) => `made ${some}`),
    ...parents(paths).flatMap((parent) =>
      batched(
        paths
          .filter((path) => parentOf(inside(path)) === parent)
          .map((path) => `${copy.dir}/${path}`),
        (some) => `put ${quote(parent)} ${some}`
      )
    ),
  ];
  const removes = (paths: readonly string[]) =>
    batched(paths.map(inside), (some) => `gone ${some}`);
  const start = [
    'set -e',
    'umask 022',
    `root=$(realpath -e -- ${quote(copy.live)})`,
    `[ "$root" = ${quote(copy.live)} ] || { echo "it leads to $root now" >&2; exit 1; }`,
    'safe() { local seen=0; while IFS= read -r -d "" at; do seen=$((seen + 1)); case "$at/" in "$root"/*) ;; *) echo "$at is outside $root" >&2; return 1 ;; esac; done < <(realpath -mz -- "$@"); [ "$seen" = $# ]; }',
    'plain() { for at in "$@"; do [ ! -L "$at" ] || { echo "$at is a link" >&2; return 1; }; done; }',
    'made() { safe "$@"; mkdir -p -- "$@"; }',
    'checked() { safe "${@%/*}"; plain "$@"; }',
    'gone() { checked "$@"; echo begun; rm -f -- "$@"; }',
    'cleared() { checked "$@"; echo begun; rmdir -- "$@"; }',
    `put() { local to=$1 from; shift; safe "$to"; for from in "$@"; do plain "$to/\${from##*/}"; done; echo begun; cp -Pf -t "$to" -- "$@"; }`,
  ].join('\n');
  const steps = [
    ...batched(parents(touched), (some) => `safe ${some}`),
    ...batched(touched.map(inside), (some) => `plain ${some}`),
    ...writes(plan.write),
    ...removes(plan.remove),
    ...removes(swap.remove),
    ...batched(swap.dirs.map(inside), (some) => `cleared ${some}`),
    ...writes(swap.write),
  ];
  return packed(steps, '\n').map((some) => `${start}\n${some}`);
}

export function keptNote(live: string, kept: readonly string[]): string | null {
  if (!kept.length) return null;
  const more = kept.length > NAMED ? ` and ${kept.length - NAMED} more` : '';
  return `Kept as changed in ${live} during the dream: ${kept.slice(0, NAMED).join(', ')}${more}. The next dream files these turns again.`;
}

async function rooted(shell: Shell, script: string, failed: string, context: Context) {
  const done = await run(shell, script, context, COPY_SECONDS);
  if (done.code !== 0) throw new Error(`${failed}: ${done.err.trim()}`);
  return done.out;
}

async function tree(
  shell: Shell,
  root: string,
  context: Context,
  only?: readonly string[]
): Promise<Tree> {
  const read: string[] = [];
  for (const paths of only ? packed(only.map(quote), ' ') : [undefined])
    read.push(await rooted(shell, treeScript(root, paths), `${root} can't be read`, context));
  return treeOf(read.join(''));
}

export async function makeCopy(
  shell: Shell,
  bundle: Bundle,
  from: From,
  context: Context
): Promise<Copy> {
  const copy = copyOf(bundle, from);
  await rooted(shell, copyScript(bundle, copy), `${from.live} couldn't be copied`, context);
  return copy;
}

const halfway = ({ live }: Copy, why: string) =>
  `writing the dream's changes to ${live} stopped halfway, so some may already be there: ${why.trim()}. The next dream files these turns again.`;

export async function writeBack(shell: Shell, copy: Copy, context: Context): Promise<string[]> {
  const failed = `the dream's changes weren't written to ${copy.live}`;
  await rooted(shell, sealScript(copy), `${copy.live} may lack the dream's changes`, context);
  const mount = await mounted(shell, copy.live, context);
  if (copy.source ? !mount || mount.empty || mount.source !== copy.source : mount)
    throw new Error(
      `${failed}: ${copy.source ? "the folder isn't open" : 'another folder is mounted over it'}`
    );
  const base = await tree(shell, copy.base, context);
  const made = await tree(shell, copy.dir, context);
  const live = await tree(shell, copy.live, context);
  const first = planOf(base, made, live);
  const touched = touchedBy(first);
  if (!touched.length) return first.kept;
  const now = await tree(shell, copy.live, context, touched);
  const plan = planOf(base, made, updated(live, touched, now));
  const as = copy.owner ? `sudo -u ${quote(copy.owner)} -- ` : '';
  const locked = `set -e; lock=${quote(lockOf(copy))}; ${claimed}; ${as}bash -c "$1" || exit`;
  let begun = false;
  for (const script of applyScripts(copy, plan)) {
    const done = await run(shell, ['bash', '-c', locked, 'bash', script], context, COPY_SECONDS);
    begun ||= done.out !== '';
    if (done.code !== 0)
      throw new Error(begun ? halfway(copy, done.err) : `${failed}: ${done.err.trim()}`);
  }
  return plan.kept;
}

export async function dropCopy(shell: Shell, copy: Copy, context: Context): Promise<void> {
  await run(shell, `${dropped(copy)}; rm -f -- ${quote(lockOf(copy))}`, context);
}
