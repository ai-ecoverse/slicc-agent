import type { Context } from '@earendil-works/chord/context';
import { quote } from '../kernel/env.ts';
import type { Copy } from './copy.ts';
import { run, type Shell } from './kernel.ts';
import { byParent, COPIES, HIDDEN, RECORD } from './saved.ts';
import { batched, COPY_SECONDS, claim, isWhole, packed, quoted, rooted, stored } from './script.ts';
import { REMEMBERED_MS } from './trees.ts';

export const PENDING = `${COPIES}/hidden`;
export const PART = `${PENDING}/part-`;

export type Place = Pick<Copy, 'live' | 'source' | 'owner'> & {
  name: string;
  saved: string;
  lock: string;
  proof?: string;
};

export const OTHER = 'another folder is there now';

export const rel = (base: string, parent: string) => `"${base}"/${quote(parent)}`;

const inOwn = ({ live, source, name, proof = name }: Place) =>
  [
    'set -e',
    `umask ${source ? '077' : '022'}`,
    `root=$(realpath -e -- ${quote(live)})`,
    `[ "$root" = ${quote(live)} ] || { echo "it leads to $root now" >&2; exit 1; }`,
    `hidden="$root"/${quote(name)}`,
    `[ -d "$root"/${quote(proof)} ] || { echo ${quote(OTHER)} >&2; exit 1; }`,
    'safe() { local seen=0; while IFS= read -r -d "" at; do seen=$((seen + 1)); case "$at/" in "$root"/*) ;; *) echo "$at is outside $root" >&2; return 1 ;; esac; done < <(realpath -mz -- "$@"); [ "$seen" = $# ]; }',
    'taken() { [ -e "$1" ] || [ -L "$1" ]; }',
    'same() { local at got want=() paths=(); for ((at = 1; at < $#; at += 2)); do want+=("${@:at:1}  ${@:at+1:1}"); paths+=("${@:at+1:1}"); [ ! -L "${@:at+1:1}" ] || return 1; done; mapfile -d "" -t got < <(sha256sum -z -- "${paths[@]}" 2>/dev/null); [ "${#got[@]}" = "${#want[@]}" ] || return 1; for at in "${!want[@]}"; do [ "${got[at]}" = "${want[at]}" ] || return 1; done; }',
    'within() { local dir=$1 at; shift; sums=() files=(); for ((at = 1; at < $#; at += 2)); do sums+=("${@:at:1}" "$dir/${@:at+1:1}"); files+=("$dir/${@:at+1:1}"); done; }',
    'changed() { echo "a file in $root changed" >&2; exit 1; }',
    `freed() { local at tries; for at in "$@"; do for ((tries = 0; tries < 10; tries++)); do taken "$at" || continue 2; sleep ${REMEMBERED_MS / 5000}; done; changed; done; }`,
    'made() { safe "$@"; mkdir -p -- "$@"; }',
    'edit() { local to=$1 from=$2; shift 2; safe "$to"; within "$to" "$@"; same "${sums[@]}" || changed; within "$from" "$@"; mv --no-copy -f -t "$to" -- "${files[@]}"; }',
    'add() { local to=$1 from=$2 at files=(); shift 2; safe "$to"; for at in "$@"; do ! taken "$to/$at" || changed; files+=("$from/$at"); done; mv --no-copy -n -t "$to" -- "${files[@]}"; }',
    'aside() { local from=$1 to=$2 at; shift 2; safe "$from" "$to"; within "$from" "$@"; same "${sums[@]}" || changed; mkdir -p -- "$to"; for at in "${files[@]}"; do ! taken "$to/${at##*/}" || changed; done; mv --no-copy -n -t "$to" -- "${files[@]}"; within "$to" "$@"; same "${sums[@]}" || changed; }',
    'named() { safe "${2%/*}"; ! taken "$2" || changed; mv --no-copy -n -T -- "$1" "$2"; }',
  ].join('\n');

export async function asOwner(
  shell: Shell,
  place: Place,
  lines: readonly string[],
  context: Context
): Promise<void> {
  const as = place.owner ? `sudo -u ${quote(place.owner)} -- ` : '';
  const locked = `set -e; lock=${quote(place.lock)}; ${claim('"$lock"')}; ${as}bash -c "$1" || exit`;
  for (const some of packed(lines, '\n')) {
    const script = `${inOwn(place)}\n${some}`;
    const done = await run(shell, ['bash', '-c', locked, 'bash', script], context, COPY_SECONDS);
    if (done.code !== 0) throw new Error(done.err.trim() || 'it stopped');
  }
}

export type State = 'hidden' | 'undo' | 'settled';

export async function record(
  shell: Shell,
  place: Place,
  state: State,
  context: Context,
  note = ':'
): Promise<void> {
  const lines = [state, place.owner ?? '', place.source, place.live, place.saved];
  const written = stored(`${PENDING}/${place.name}`, lines, `${PART}${place.name}`);
  const script = ['set -e', `mkdir -p -- ${quote(PENDING)}`, ...written, note].join('\n');
  await rooted(shell, script, 'the hidden folder', context);
}

const REMOVE =
  'for tries in 1 2 3 4; do [ $tries != 4 ] || exit 1; ! rm -rf -- "$hidden" 2>/dev/null || break; sleep 0.2; done; ! taken "$hidden"';
export async function closed(shell: Shell, place: Place, context: Context): Promise<void> {
  await run(shell, `rm -f -- ${quote(`${PENDING}/${place.name}`)}`, context);
}

export async function removed(shell: Shell, place: Place, context: Context): Promise<void> {
  await record(shell, place, 'settled', context);
  const gone = await asOwner(shell, place, [REMOVE], context).then(
    () => true,
    () => false
  );
  if (gone) await closed(shell, place, context);
}

export const copies = (from: string, to: string, paths: readonly string[]): string[] =>
  byParent(paths).flatMap(([parent, some]) => [
    `mkdir -p -- ${rel(to, parent)}`,
    ...batched(
      quoted(some.map((path) => `${from}/${path}`)),
      (few) => `cp -Pf -t ${rel(to, parent)} -- ${few}`
    ),
  ]);

export function modeLines(
  files: readonly (readonly [mode: string | undefined, word: string])[]
): string[] {
  const byMode = new Map<string, string[]>();
  for (const [mode, word] of files) if (mode) byMode.set(mode, [...(byMode.get(mode) ?? []), word]);
  return [...byMode].flatMap(([mode, words]) => {
    const [bits, group] = mode.split(':');
    return batched(
      words,
      (some) =>
        `chgrp ${group} -- ${some} 2>/dev/null || :\nchmod ${bits} -- ${some} 2>/dev/null || :`
    );
  });
}

export async function lent(
  shell: Shell,
  { from, to, owner }: { from: string; to: string; owner: string | undefined },
  paths: readonly string[],
  context: Context
): Promise<void> {
  if (!paths.length) return;
  const lines = [
    'rm -rf -- "$to" && mkdir -- "$to"',
    ...copies(from, '$to', paths),
    `chown -hR -- ${quote(owner ?? 'root')} "$to"`,
  ];
  for (const some of packed(lines, '\n'))
    await rooted(shell, `set -e\numask 077\nto=${quote(to)}\n${some}`, 'the old text', context);
}

const undoFor = (key: string) => `${HIDDEN}${key}-undo-`;

export const undoOf = (key: string, saved: string) =>
  `${undoFor(key)}${saved.slice(saved.lastIndexOf('-') + 1)}`;

export const isUndo = (key: string, name: string) => name.startsWith(undoFor(key));

export async function hiddenOf(
  shell: Shell,
  key: string,
  saved: string,
  context: Context
): Promise<{ name: string; settled: boolean }[]> {
  const script = [
    'shopt -s dotglob nullglob',
    `for at in ${quote(PENDING)}/${quote(`${HIDDEN}${key}-`)}*; do mapfile -d "" -t of < "$at"; ! ${isWhole(RECORD)} || [ "\${of[4]}" != ${quote(saved)} ] || echo "\${of[0]} \${at##*/}"; done`,
  ].join('\n');
  const out = await rooted(shell, script, 'the records', context);
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split(' ') as [string, string])
    .filter(([, name]) => !isUndo(key, name))
    .map(([state, name]) => ({ name, settled: state === 'settled' }));
}
