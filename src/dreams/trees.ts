import type { Context } from '@earendil-works/chord/context';
import { quote } from '../kernel/env.ts';
import type { Shell } from './kernel.ts';
import { batched, GONE, LOOKS, packed, quoted, rooted, settledRead } from './script.ts';

export type Tree = { files: Map<string, string>; dirs: Set<string>; others: Set<string> };

export type Seen = Tree & { answers: Set<string> };

const WALK = ['set -e', 'declare -A here', 'shopt -u dotglob', 'shopt -s globstar nullglob'];

const HASHED =
  'hashed() { local at one some; for ((at = 1; at <= $#; at += 500)); do some=("${@:at:500}"); sha256sum -z -- "${some[@]}" 2>/dev/null && continue; for one in "${some[@]}"; do [ ! -e "$one" ] || printf \'unread %s\\0\' "$one"; done; sha256sum -z -- "${some[@]}" 2>/dev/null || :; done; }';

function listScript(root: string, each: string, end: string): string {
  return [
    ...WALK,
    HASHED,
    `cd -- ${root ? quote(root) : '"$root"'}`,
    'files=()',
    'for path in **/*; do',
    '  if [ -L "$path" ]; then here["$path"]=other; printf \'other ./%s\\0\' "$path"',
    `  elif [ -f "$path" ]; then ${each}`,
    '  elif [ -d "$path" ]; then here["$path"]=dir; printf \'dir ./%s\\0\' "$path"',
    '  elif [ -e "$path" ]; then here["$path"]=other; printf \'other ./%s\\0\' "$path"; fi',
    'done',
    'for path in **/.*; do printf \'other ./%s\\0\' "$path"; done',
    end,
  ].join('\n');
}

export const treeScript = (root: string) =>
  listScript(root, 'files+=("./$path")', 'hashed "${files[@]}"\nls -AR -- . > /dev/null');

const namesScript = (root: string) => listScript(root, 'printf \'file ./%s\\0\' "$path"', ':');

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

export const tree = (shell: Shell, root: string, context: Context): Promise<Tree> =>
  settledRead(async () =>
    treeOf(await rooted(shell, treeScript(root), `${root} can't be read`, context))
  );

const unread = ({ files }: Tree) => [...files.values()].includes('unread');

async function untilRead<T extends Tree>(look: () => Promise<T>): Promise<T> {
  let found = await look();
  for (let tries = 1; tries < LOOKS && unread(found); tries++) found = await look();
  return found;
}

export const readTree = (shell: Shell, root: string, context: Context): Promise<Tree> =>
  untilRead(() => tree(shell, root, context));

export async function wholeTree(shell: Shell, root: string, context: Context): Promise<Tree> {
  const found = await readTree(shell, root, context);
  if (unread(found)) throw new Error(`${root} can't be read`);
  return found;
}

export const names = (shell: Shell, root: string, context: Context): Promise<Tree> =>
  settledRead(async () =>
    treeOf(await rooted(shell, namesScript(root), `${root} can't be read`, context))
  );

export async function treeIf(
  shell: Shell,
  root: string,
  context: Context
): Promise<Tree | undefined> {
  const none = `if [ ! -d ${quote(root)} ]; then gone ${quote(root)}; printf 'none ./.\\0'; exit 0; fi`;
  const script = `${GONE}\n${none}\n${treeScript(root)}`;
  const read = () => rooted(shell, script, `${root} can't be read`, context);
  const found = treeOf(await settledRead(read));
  return found.files.get('.') === 'none' ? undefined : found;
}

export const REMEMBERED_MS = 1000;

const ASK = [
  'asked=() doubtful=()',
  'there() { [ -e "./$1" ] || [ -L "./$1" ]; }',
  'ask() { local path at; for path in "$@"; do if [ "${here["$path"]-}" = file ]; then asked+=("./$path"); fi; at=$path; while :; do if [ ! "${here["$at"]+x}" ] && there "$at"; then doubtful+=("$at"); fi; [[ "$at" == */* ]] || break; at=${at%/*}; done; done; }',
  `answered() { local at; [ \${#doubtful[@]} = 0 ] || sleep ${(REMEMBERED_MS + 200) / 1000}; for at in "\${doubtful[@]}"; do if there "$at"; then printf 'answers ./%s\\0' "$at"; fi; done; }`,
].join('\n');

const LISTED = listScript('', 'here["$path"]=file; printf \'file ./%s\\0\' "$path"', ':');

function taken(seen: Seen, text: string): void {
  const listed = treeOf(text);
  for (const [path, kind] of listed.files)
    if (kind === 'answers') seen.answers.add(path);
    else if (kind !== 'file' || !seen.files.has(path)) seen.files.set(path, kind);
  for (const path of listed.dirs) seen.dirs.add(path);
  for (const path of listed.others) seen.others.add(path);
}

export const look = (
  shell: Shell,
  root: string,
  paths: readonly string[],
  asking: boolean,
  context: Context
): Promise<Seen> =>
  untilRead(() =>
    settledRead(async () => {
      const seen: Seen = {
        files: new Map(),
        dirs: new Set(),
        others: new Set(),
        answers: new Set(),
      };
      const start = [ASK, `root=${quote(root)}`, LISTED].join('\n');
      const end = ['hashed "${asked[@]}"', ...(asking ? ['answered'] : [])].join('\n');
      const asks = packed(
        batched(quoted(paths), (some) => `ask ${some}`),
        '\n'
      );
      for (const script of asks.length ? asks : [':'])
        taken(
          seen,
          await rooted(shell, [start, script, end].join('\n'), `${root} can't be read`, context)
        );
      return seen;
    })
  );
