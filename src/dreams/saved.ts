import type { Context } from '@earendil-works/chord/context';
import { quote } from '../kernel/env.ts';
import { run, type Shell } from './kernel.ts';
import { batched, COPY_SECONDS, packed, parentOf, quoted, rooted } from './script.ts';
import { type Tree, tree, treeIf } from './trees.ts';

export const COPIES = '/var/lib/slicc/agent/dreams';
export const SAVED_DAYS = 30;
export const SAVED_DREAMS = 10;
export const SAVED_MB = 100;

const SAVED = '-saved-';

export class NotSaved extends Error {}

export function byParent(paths: readonly string[]): [string, string[]][] {
  const groups = new Map<string, string[]>();
  for (const path of paths) {
    const parent = parentOf(path);
    groups.set(parent, [...(groups.get(parent) ?? []), path]);
  }
  return [...groups];
}

export const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

export async function newSaved(
  shell: Shell,
  key: string,
  note: string,
  context: Context
): Promise<string> {
  const script = [
    'set -e',
    'at=$(date +%s)',
    `while [ -e ${quote(`${COPIES}/${key}${SAVED}`)}"$at" ]; do at=$((at + 1)); done`,
    `mkdir -m 700 -- ${quote(`${COPIES}/${key}${SAVED}`)}"$at"`,
    `printf '%s\\n' ${quote(`${COPIES}/${key}${SAVED}`)}"$at" > ${quote(note)}`,
    'echo "$at"',
  ].join('\n');
  const made = await run(shell, script, context);
  if (made.code !== 0) throw new NotSaved(made.err.trim());
  return `${COPIES}/${key}${SAVED}${made.out.trim()}`;
}

export async function modesOf(
  shell: Shell,
  root: string,
  paths: readonly string[],
  context: Context
): Promise<Map<string, string>> {
  const modes = new Map<string, string>();
  const start = `cd -- ${quote(root)}`;
  const asked = batched(
    quoted(paths.map((path) => `./${path}`)),
    (some) => `stat --printf '%a:%g ./%n\\0' -- ${some} 2>/dev/null || :`
  );
  for (const script of packed(asked, '\n')) {
    const { out } = await run(shell, `${start}\n${script}`, context, COPY_SECONDS);
    for (const line of out.split('\0')) {
      const [, mode, path] = /^(\d+:\d+) \.\/\.\/([\s\S]+)$/.exec(line) ?? [];
      if (mode && path) modes.set(path, mode);
    }
  }
  return modes;
}

export type Originals = {
  dir: string;
  live: string;
  base: string;
  files: ReadonlyMap<string, string>;
  modes: ReadonlyMap<string, string>;
};

export async function save(
  shell: Shell,
  { dir, live, base, files, modes }: Originals,
  anew: boolean,
  context: Context
): Promise<void> {
  const paths = [...files.keys()];
  const old = `rm -rf -- ${quote(`${dir}/files`)} ${quote(`${dir}/list`)}`;
  const lines = [
    ...(anew ? [old] : []),
    `mkdir -p -- ${quote(`${dir}/files`)}`,
    ...byParent(paths).flatMap(([parent, some]) => {
      const to = quote(`${dir}/files/${parent}`);
      const from = quoted(some.map((path) => `${base}/${path}`));
      return [`mkdir -p -- ${to}`, ...batched(from, (few) => `cp -Pf -t ${to} -- ${few}`)];
    }),
    ...batched(
      quoted(
        paths.map((path) => `${modes.get(path)?.split(':')[0] ?? '-'} ${files.get(path)}  ${path}`)
      ),
      (some) => `printf '%s\\n' ${some} >> ${quote(`${dir}/list`)}`
    ),
  ];
  try {
    for (const script of packed(lines, '\n'))
      await rooted(shell, `set -e\numask 077\n${script}`, 'the old files', context);
    const kept = await tree(shell, `${dir}/files`, context);
    const wrong = paths.find((path) => kept.files.get(path) !== files.get(path));
    if (wrong) throw new Error(`the copy of ${wrong} isn't right`);
    const end = `printf '%s\\n' ${quote(live)} > ${quote(`${dir}/folder`)} && : > ${quote(`${dir}/complete`)}`;
    await rooted(shell, end, 'the old files', context);
  } catch (error) {
    throw new NotSaved((error as Error).message);
  }
}

export async function savedIn(shell: Shell, dir: string, context: Context): Promise<Tree> {
  const none: Tree = { files: new Map(), dirs: new Set(), others: new Set() };
  return (dir && (await treeIf(shell, `${dir}/files`, context))) || none;
}

export async function pruneSaved(shell: Shell, context: Context): Promise<void> {
  const script = [
    'shopt -s dotglob nullglob',
    `cd -- ${quote(COPIES)} 2>/dev/null || exit 0`,
    'now=$(date +%s)',
    'held=$(cat -- /dev/null hidden/* */saved 2>/dev/null)',
    'last= count=0 size=0',
    `all=(*${SAVED}*)`,
    'for ((at = ${#all[@]} - 1; at >= 0; at--)); do',
    '  dir=${all[at]}',
    `  key=\${dir%${SAVED}*} time=\${dir##*${SAVED}}`,
    '  [ "$key" = "$last" ] || { last=$key count=0 size=0; }',
    '  [[ "$held" != *"/$dir"* ]] || continue',
    '  if [ ! -e "$dir/complete" ] || { [ ! -e "$dir/list" ] && [ ! -e "$dir/found" ] && [ ! -e "$dir/whole" ]; }; then rm -rf -- "$dir"; continue; fi',
    '  used=$(du -sk -- "$dir") used=${used%%[!0-9]*}',
    '  count=$((count + 1)) size=$((size + used))',
    `  if [ $((now - time)) -gt ${SAVED_DAYS * 86_400} ] || [ "$count" -gt ${SAVED_DREAMS} ] || { [ "$count" -gt 1 ] && [ "$size" -gt ${SAVED_MB * 1024} ]; }; then rm -rf -- "$dir"; fi`,
    'done',
  ].join('\n');
  await run(shell, script, context, COPY_SECONDS).catch(() => undefined);
}

export async function savedRows(shell: Shell | undefined, context: Context): Promise<string> {
  if (!shell) return '';
  const script = [
    'shopt -s nullglob',
    `for dir in ${quote(COPIES)}/*${SAVED}*; do`,
    `  if [ -e "$dir/complete" ]; then printf '%s\\t%s\\t%s\\n' "\${dir##*${SAVED}}" "$(< "$dir/folder")" "$dir"; fi`,
    'done',
  ].join('\n');
  const read = await run(shell, script, context).catch(() => undefined);
  const rows = (read?.out ?? '').split('\n').flatMap((line) => {
    const [at, folder, dir] = line.split('\t');
    return at && folder && dir
      ? [['saved', `kb ${folder}`, new Date(Number(at) * 1000).toISOString(), dir].join('\t')]
      : [];
  });
  if (!rows.length) return '';
  return `${rows.join('\n')}\nEach saved folder has the files a dream changed or removed, as they were before it. To get one back: sudo cat <saved folder>/files/<file> > <knowledge base>/<file>. They stay for ${SAVED_DAYS} days, at most ${SAVED_DREAMS} dreams and ${SAVED_MB} MB for each knowledge base.\n`;
}
