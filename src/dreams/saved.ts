import type { Context } from '@earendil-works/chord/context';
import { quote } from '../kernel/env.ts';
import { run, type Shell } from './kernel.ts';
import {
  batched,
  COPY_SECONDS,
  isWhole,
  packed,
  parentOf,
  quoted,
  rooted,
  stored,
  textIf,
} from './script.ts';
import { type Tree, tree, treeIf, treeOf } from './trees.ts';

export const COPIES = '/var/lib/slicc/agent/dreams';
export const HIDDEN = '.slicc-dream-in-progress-';
export const RECORD = 5;
export const SAVED_DAYS = 30;
export const SAVED_DREAMS = 10;
export const SAVED_MB = 100;

export const SAVED = '-saved-';

export const UNDONE =
  'not every old file is back in the knowledge base yet, so no dream starts there: SLICC tries again every 5 minutes and when it starts; the folder must be open and writable and have space';

export const otherText = (dir: string) =>
  `not every old file is back, because another folder is there now: SLICC writes none of them into that one, and puts them back when the right one is there again; to give them up instead, remove this saved folder: sudo rm -r ${dir}`;

export const untidyText = (hidden: string, saved: string) =>
  `and starts no dream there before. It tries every 5 minutes and when it starts; the folder must be open and writable and have space. If it stays like this, move ${hidden} out of the knowledge base, or remove it if its files are exactly the same in ${saved}/files: a note somebody changed during that dream may be in it.`;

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
    'echo "$at"',
  ].join('\n');
  const made = await run(shell, script, context);
  if (made.code !== 0) throw new NotSaved(made.err.trim());
  const dir = `${COPIES}/${key}${SAVED}${made.out.trim()}`;
  await rooted(shell, `set -e\n${stored(note, [dir]).join('\n')}`, 'the old files', context).catch(
    (error: Error) => {
      throw new NotSaved(error.message);
    }
  );
  return dir;
}

const MODES =
  'modes() { local at; stat --printf \'%a:%g ./%n\\0\' -- "$@" 2>/dev/null || for at in "$@"; do if [ -e "$at" ]; then stat --printf \'%a:%g ./%n\\0\' -- "$at" || exit 1; fi; done; }';

export async function modesOf(
  shell: Shell,
  root: string,
  paths: readonly string[],
  context: Context
): Promise<Map<string, string>> {
  const modes = new Map<string, string>();
  const start = `cd -- ${quote(root)} || exit\n${MODES}`;
  const asked = batched(quoted(paths.map((path) => `./${path}`)), (some) => `modes ${some}`);
  for (const script of packed(asked, '\n')) {
    const out = await rooted(shell, `${start}\n${script}`, 'the modes', context);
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
  made: ReadonlySet<string>;
  rest?: ReadonlyMap<string, string>;
};

export async function save(
  shell: Shell,
  { dir, live, base, files, modes, made, rest = new Map() }: Originals,
  anew: boolean,
  context: Context
): Promise<void> {
  const paths = [...files.keys()];
  const old = `rm -rf -- ${quoted(['files', 'list', 'made', 'modes', 'rest'].map((name) => `${dir}/${name}`)).join(' ')}`;
  const asked = [
    ...stored(
      `${dir}/modes`,
      [...modes].map(([path, mode]) => `${mode} ./${path}`)
    ),
    ...stored(`${dir}/made`, [...made]),
    ...stored(
      `${dir}/rest`,
      [...rest].map(([path, hash]) => `${hash} ./${path}`)
    ),
  ];
  const more = batched(
    quoted([...made]),
    (some) => `printf '%s\\0' ${some} >> ${quote(`${dir}/made`)}`
  );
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
    ...(anew ? asked : more),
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

export async function madeIn(shell: Shell, dir: string, context: Context): Promise<Set<string>> {
  const out = (await textIf(shell, `${dir}/made`, context)) ?? '';
  return new Set(out.split('\0').filter(Boolean));
}

export async function restIn(
  shell: Shell,
  dir: string,
  context: Context
): Promise<ReadonlyMap<string, string> | undefined> {
  const out = await textIf(shell, `${dir}/rest`, context);
  return out === undefined ? undefined : treeOf(out).files;
}

export async function noteOther(
  shell: Shell,
  dir: string,
  other: boolean,
  context: Context
): Promise<void> {
  const at = quote(`${dir}/other`);
  await run(shell, other ? `[ ! -d ${quote(dir)} ] || : > ${at}` : `rm -f -- ${at}`, context);
}

export async function firstTold(shell: Shell, dir: string, context: Context): Promise<boolean> {
  const at = quote(`${dir}/told`);
  return (await run(shell, `[ ! -e ${at} ] && : 2>/dev/null > ${at}`, context)).code === 0;
}

export async function savedModes(
  shell: Shell,
  dir: string,
  context: Context
): Promise<Map<string, string>> {
  const out = (await textIf(shell, `${dir}/modes`, context)) ?? '';
  return new Map([...treeOf(out).files].filter(([, mode]) => /^\d+:\d+$/.test(mode)));
}

export async function noteBeside(
  shell: Shell,
  dir: string,
  paths: readonly string[],
  context: Context
): Promise<void> {
  const text = quoted(paths).join(' ');
  const script = `[ ! -d ${quote(dir)} ] || printf '%s\\0' ${text} >> ${quote(`${dir}/beside`)}`;
  await rooted(shell, script, 'the note', context);
}

const HELD = [
  'held= named= unsure= owed=; declare -A tidy',
  `for at in hidden/${HIDDEN}*; do`,
  '  mapfile -d "" -t of < "$at"',
  `  if ! ${isWhole(RECORD)}; then key=\${at#hidden/${HIDDEN}} unsure+=" \${key%%-*} "; continue; fi`,
  '  named+="${of[4]} "',
  '  [ "${of[0]}" != settled ] || continue',
  '  held+="${of[4]} "',
  '  if [ "${of[0]}" = undo ]; then owed+="${of[4]} "; else tidy["${of[4]##*/}"]="${of[3]}/${at##*/}"; fi',
  'done',
  `holds() { [[ "$held" == *"/$1 "* || "$unsure" == *" \${1%%-*} "* ]]; }`,
];

export async function pruneSaved(shell: Shell, context: Context): Promise<void> {
  const script = [
    'shopt -s dotglob nullglob',
    `cd -- ${quote(COPIES)} 2>/dev/null || exit 0`,
    'now=$(date +%s)',
    '[ ! -e hidden ] || ls -- hidden > /dev/null || exit 1',
    ...HELD,
    `for at in */saved; do mapfile -d "" -t of < "$at"; if ${isWhole(1)}; then held+="\${of[0]} "; else unsure+=" \${at%%/*} "; fi; done`,
    'for dir in *-lent-*; do holds "${dir/-lent-/-saved-}" || rm -rf -- "$dir"; done',
    'last= count=0 size=0',
    `all=(*${SAVED}*)`,
    'for ((at = ${#all[@]} - 1; at >= 0; at--)); do',
    '  dir=${all[at]}',
    `  key=\${dir%${SAVED}*} time=\${dir##*${SAVED}}`,
    '  [ "$key" = "$last" ] || { last=$key count=0 size=0; }',
    '  ! holds "$dir" || continue',
    '  if [ ! -e "$dir/complete" ] || { [ ! -e "$dir/list" ] && [ ! -e "$dir/found" ] && [ ! -e "$dir/whole" ] && [[ "$named" != *"/$dir "* ]]; }; then rm -rf -- "$dir"; continue; fi',
    '  used=$(du -sk -- "$dir") used=${used%%[!0-9]*}',
    '  count=$((count + 1)) size=$((size + used))',
    `  if [ $((now - time)) -gt ${SAVED_DAYS * 86_400} ] || [ "$count" -gt ${SAVED_DREAMS} ] || { [ "$count" -gt 1 ] && [ "$size" -gt ${SAVED_MB * 1024} ]; }; then rm -rf -- "$dir"; fi`,
    'done',
  ].join('\n');
  await run(shell, script, context, COPY_SECONDS).catch(() => undefined);
}

type Row = { at: string; folder: string; dir: string; undone: string; beside: string[] };

async function rowsOf(shell: Shell, context: Context): Promise<Row[]> {
  const script = [
    'shopt -s dotglob nullglob',
    `cd -- ${quote(COPIES)} 2>/dev/null || exit 0`,
    ...HELD,
    `for dir in *${SAVED}*; do`,
    '  [ -e "$dir/complete" ] || continue',
    '  if holds "$dir"; then undone="tidying ${tidy[$dir]}"; [[ "$owed" != *"/$dir "* && "$unsure" != *" ${dir%%-*} "* ]] || undone=yes; [ ! -e "$dir/other" ] || undone=other; else undone=; fi',
    `  printf '%s\\0' "\${dir##*${SAVED}}" "$(< "$dir/folder")" "$dir" "$undone"`,
    '  if [ -e "$dir/beside" ]; then cat -- "$dir/beside"; fi',
    "  printf '\\0'",
    'done',
  ].join('\n');
  const { out } = await run(shell, script, context);
  const rows: Row[] = [];
  const parts = out.split('\0');
  for (let at = 0; at + 4 < parts.length; at++) {
    const [time = '', folder = '', dir = '', undone = ''] = parts.slice(at, at + 4);
    const end = parts.indexOf('', at + 4);
    const beside = [...new Set(parts.slice(at + 4, end))];
    rows.push({ at: time, folder, dir: `${COPIES}/${dir}`, undone, beside });
    at = end;
  }
  return rows;
}

const GET_BACK =
  'saved=\'<saved folder>\' kb=\'<knowledge base>\' file=\'<file>\' new=$(mktemp); (set -o pipefail; sudo cat -- "$saved/files/$file" | tee -- "$new" > /dev/null) && mkdir -p -- "$(dirname -- "$kb/$file")" && cp -- "$new" "$kb/$file"';

const plainRow = (text: string) => text.replace(/\s/g, ' ');

const undoneText = (undone: string, dir: string) => {
  if (undone === 'other') return otherText(dir);
  return undone === 'yes'
    ? UNDONE
    : `SLICC still has to tidy up after this dream ${untidyText(undone.slice('tidying '.length), dir)}`;
};

export async function savedRows(shell: Shell | undefined, context: Context): Promise<string> {
  const rows = shell ? await rowsOf(shell, context).catch(() => []) : [];
  if (!rows.length) return '';
  const lines = rows.map(({ at, folder, dir, undone, beside }) =>
    [
      'saved',
      `kb ${folder}`,
      new Date(Number(at) * 1000).toISOString(),
      dir,
      ...(undone ? [undoneText(undone, dir)] : []),
      ...(beside.length ? [`put back beside newer files: ${beside.join(', ')}`] : []),
    ]
      .map(plainRow)
      .join('\t')
  );
  return `${lines.join('\n')}\nEach saved folder has the files a dream changed or removed, as they were before it. To get one back, run this in the cone's terminal, not as root: ${GET_BACK}\nThey stay for ${SAVED_DAYS} days, at most ${SAVED_DREAMS} dreams and ${SAVED_MB} MB for each knowledge base.\n`;
}
