import type { Context } from '@earendil-works/chord/context';
import { quote } from '../kernel/env.ts';
import { type Copy, isOpen } from './copy.ts';
import { run, type Shell } from './kernel.ts';
import { byParent, COPIES, nameOf, savedIn } from './saved.ts';
import { batched, COPY_SECONDS, packed, parentOf, quoted, rooted } from './script.ts';
import { look, REMEMBERED_MS, tree, treeIf } from './trees.ts';

export const HIDDEN = '.slicc-dream-in-progress-';
export const PENDING = `${COPIES}/hidden`;
const LOCK = `${PENDING}.pid`;

export type Place = Pick<Copy, 'live' | 'source' | 'owner'> & {
  name: string;
  saved: string;
  lock: string;
};

export const rel = (base: string, parent: string) => `"${base}"/${quote(parent)}`;

const inOwn = ({ live, name }: Place) =>
  [
    'set -e',
    'umask 022',
    `root=$(realpath -e -- ${quote(live)})`,
    `[ "$root" = ${quote(live)} ] || { echo "it leads to $root now" >&2; exit 1; }`,
    `hidden="$root"/${quote(name)}`,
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
    'back() { local from=$1 to=$2 at; shift 2; safe "$from" "$to"; mkdir -p -- "$to"; for at in "$@"; do taken "$to/$at" || mv --no-copy -n -T -- "$from/$at" "$to/$at"; done; }',
  ].join('\n');

export async function asOwner(
  shell: Shell,
  place: Place,
  lines: readonly string[],
  context: Context
): Promise<void> {
  const as = place.owner ? `sudo -u ${quote(place.owner)} -- ` : '';
  const locked = `set -e; lock=${quote(place.lock)}; echo $$ > "$lock"; ${as}bash -c "$1" || exit`;
  for (const some of packed(lines, '\n')) {
    const script = `${inOwn(place)}\n${some}`;
    const done = await run(shell, ['bash', '-c', locked, 'bash', script], context, COPY_SECONDS);
    if (done.code !== 0) throw new Error(done.err.trim() || 'it stopped');
  }
}

export async function record(
  shell: Shell,
  place: Place,
  settled: boolean,
  context: Context,
  note = ':'
): Promise<void> {
  const state = settled ? 'settled' : 'open';
  const lines = [state, place.owner ?? '', place.source, place.live, place.saved];
  const at = quote(`${PENDING}/${place.name}`);
  const script = `${note} && mkdir -p -- ${quote(PENDING)} && printf '%s\\n' ${quoted(lines).join(' ')} > ${at}`;
  await rooted(shell, script, 'the hidden folder', context);
}

const REMOVE =
  'for tries in 1 2 3; do ! rm -rf -- "$hidden" 2>/dev/null || break; sleep 0.2; done; ! taken "$hidden"';

async function removed(shell: Shell, place: Place, context: Context): Promise<void> {
  const gone = await asOwner(shell, place, [REMOVE], context).then(
    () => true,
    () => false
  );
  if (gone) await run(shell, `rm -f -- ${quote(`${PENDING}/${place.name}`)}`, context);
}

async function keepFound(
  shell: Shell,
  place: Place,
  paths: ReadonlyMap<string, string>,
  context: Context
): Promise<void> {
  const to = `${place.saved}/found`;
  const lines = byParent([...paths.keys()]).flatMap(([parent, some]) => [
    `mkdir -p -- ${quote(`${to}/${parent}`)}`,
    ...batched(
      quoted(some.map((path) => `${place.live}/${place.name}/old/${path}`)),
      (few) => `cp -Pf -t ${quote(`${to}/${parent}`)} -- ${few}`
    ),
  ]);
  for (const script of packed(lines, '\n'))
    await rooted(shell, `set -e\numask 077\n${script}`, 'a file you changed', context);
  const kept = await tree(shell, to, context);
  for (const [path, hash] of paths)
    if (kept.files.get(path) !== hash) throw new Error(`${path} couldn't be kept`);
}

async function returned(
  shell: Shell,
  place: Place,
  paths: readonly string[],
  context: Context
): Promise<void> {
  const seen = await look(shell, place.live, paths, true, context);
  const free = paths.filter((path) => {
    if (seen.files.has(path) || seen.dirs.has(path) || seen.others.has(path)) return false;
    if (seen.answers.has(path)) return false;
    for (let at = parentOf(path); at; at = parentOf(at))
      if (seen.files.has(at) || seen.others.has(at) || seen.answers.has(at)) return false;
    return true;
  });
  const lines = byParent(free).flatMap(([parent, some]) =>
    batched(
      quoted(some.map(nameOf)),
      (few) => `back ${rel('$hidden/old', parent)} ${rel('$root', parent)} ${few}`
    )
  );
  await asOwner(shell, place, lines, context);
}

export async function settleHidden(
  shell: Shell,
  place: Place,
  back: boolean,
  context: Context
): Promise<string[]> {
  const at = `${place.live}/${place.name}/old`;
  const old = async () => [...((await treeIf(shell, at, context))?.files ?? [])];
  let rest = await old();
  if (rest.length) {
    const saved = (await savedIn(shell, place.saved, context)).files;
    const unknown = ([path, hash]: [string, string]) => saved.get(path) !== hash;
    const returning = rest.filter((one) => back || unknown(one)).map(([path]) => path);
    if (returning.length) {
      await returned(shell, place, returning, context);
      rest = await old();
    }
    rest = rest.filter(unknown);
    if (rest.length) {
      if (!place.saved) throw new Error(`${rest[0]?.[0]} is still in ${at}`);
      await keepFound(shell, place, new Map(rest), context);
    }
    await record(shell, place, true, context);
  }
  await removed(shell, place, context);
  return rest.map(([path]) => path);
}

export async function sweepHidden(shell: Shell, context: Context): Promise<boolean> {
  const script = [
    'shopt -s dotglob nullglob',
    `for at in ${quote(PENDING)}/*; do name=\${at##*/} key=\${name#${HIDDEN}} key=\${key%%-*}`,
    `  [ -e ${quote(COPIES)}/"$key" ] || { printf '%s\\n' "$name"; cat -- "$at"; }`,
    'done',
  ].join('\n');
  const read = await run(shell, script, context).catch(() => undefined);
  if (!read?.out) return false;
  const lines = read.out.split('\n');
  for (let at = 0; at + 5 < lines.length; at += 6) {
    const [name = '', state, owner = '', source = '', live = '', saved = ''] = lines.slice(at);
    const place: Place = { name, source, live, saved, lock: LOCK, ...(owner ? { owner } : {}) };
    try {
      if (!(await isOpen(shell, place, context))) continue;
      if (state === 'settled') await removed(shell, place, context);
      else await settleHidden(shell, place, true, context);
    } catch {}
  }
  const after = `rm -f -- ${quote(LOCK)}\n${script}`;
  const left = await run(shell, after, context).catch(() => undefined);
  return Boolean(left?.out);
}
