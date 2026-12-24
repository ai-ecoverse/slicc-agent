import type { Context } from '@earendil-works/chord/context';
import { quote } from '../kernel/env.ts';
import { asOwner, closed, copies, lent, modeLines, type Place, rel, removed } from './hidden.ts';
import { run, type Shell } from './kernel.ts';
import { loose } from './plan.ts';
import { proofMade, proven } from './same.ts';
import { COPIES, madeIn, nameOf, noteBeside, SAVED, savedIn, savedModes } from './saved.ts';
import { batched, packed, parentOf, quoted, rooted } from './script.ts';
import { look, type Seen, type Tree, tree, treeIf, treeOf } from './trees.ts';

const ROUNDS = 8;

type Files = ReadonlyMap<string, string>;

type Source = { files: Files; from: string; made: ReadonlySet<string>; undo: boolean };

const inside = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);

const LINES = [
  'export LC_ALL=C',
  'shopt -u dotglob',
  'shopt -s globstar nullglob',
  'files=()',
  'for path in **/*; do if [ -f "$path" ] && [ ! -L "$path" ]; then files+=("./$path"); fi; done',
  ': > "$lines"',
  'for ((at = 0; at < ${#files[@]}; at += 500)); do sort -u -- "$lines" "${files[@]:at:500}" > "$lines.next" && mv -T -- "$lines.next" "$lines"; done',
  'short() { local path; for path in "$@"; do sort -u -- "$from/$path" > "$lines.old"; comm -23 -- "$lines.old" "$lines" > "$lines.gone"; [ ! -s "$lines.gone" ] || printf \'short ./%s\\0\' "$path"; done; }',
].join('\n');

async function shortOf(
  shell: Shell,
  place: Place,
  { files, from }: Source,
  context: Context
): Promise<Set<string>> {
  const short = new Set<string>();
  if (!files.size) return short;
  const lines = `${COPIES}/${place.name}-lent-lines`;
  const start = [
    'set -e',
    'set -o pipefail',
    'umask 077',
    `lines=${quote(lines)} from=${quote(from)}`,
    `cd -- ${quote(place.live)}`,
    LINES,
  ].join('\n');
  for (const some of packed(
    batched(quoted([...files.keys()]), (few) => `short ${few}`),
    '\n'
  ))
    for (const path of treeOf(
      await rooted(
        shell,
        `${start}\n${some}\nrm -f -- "$lines" "$lines.old" "$lines.gone"`,
        'the lines',
        context
      )
    ).files.keys())
      short.add(path);
  return short;
}

type Spot = {
  dir: string;
  name: string;
  evict?: string;
  swap?: string;
  beside?: true;
  there?: true;
};

type Room = { now: Tree; seen: Seen; made: ReadonlySet<string>; given: Set<string> };

type Spots = readonly (readonly [path: string, spot: Spot])[];

const NAME_BYTES = 200;

function besideOf(dir: string, name: string, { now, given }: Room): Spot {
  const dot = name.lastIndexOf('.');
  const [stem, end] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  const short = new TextEncoder().encode(name).length > NAME_BYTES ? stem.slice(0, 40) : stem;
  const all = new Set([...now.files.keys(), ...now.dirs, ...now.others, ...given].map(loose));
  for (let count = 1; ; count++) {
    const free = `${short} (before the dream${count > 1 ? ` ${count}` : ''})${end}`;
    if (all.has(loose(inside(dir, free)))) continue;
    given.add(inside(dir, free));
    return { dir, name: free, beside: true };
  }
}

function realOf(at: string, asked: string, { now, seen }: Room): string | undefined {
  if (now.files.has(at) || now.dirs.has(at) || now.others.has(at)) return at;
  if (!seen.answers.has(asked)) return undefined;
  const all = [...now.files.keys(), ...now.dirs, ...now.others];
  return all.find((other) => parentOf(other) === parentOf(at) && loose(other) === loose(at)) ?? at;
}

function spotOf(path: string, own: string, room: Room): Spot {
  const { now, made } = room;
  const ours = (at: string) => made.has(now.files.get(at) ?? '');
  const parts = path.split('/');
  const name = nameOf(path);
  let dir = '';
  for (let at = 0; at < parts.length - 1; at++) {
    const next = inside(dir, parts[at] as string);
    const real = realOf(next, parts.slice(0, at + 1).join('/'), room);
    if (real !== undefined && !now.dirs.has(real)) {
      if (!ours(real)) return besideOf(dir, name, room);
      return { dir: [next, ...parts.slice(at + 1, -1)].join('/'), name, evict: real };
    }
    dir = real ?? next;
  }
  const to = inside(dir, name);
  const real = realOf(to, path, room);
  if (real === undefined) return { dir, name };
  if (now.files.get(real) === own) return { dir, name, there: true };
  if (!ours(real)) return besideOf(dir, name, room);
  return real === to
    ? { dir, name, swap: now.files.get(to) as string }
    : { dir, name, evict: real };
}

async function spotsFor(
  shell: Shell,
  place: Place,
  source: Source,
  now: Tree,
  context: Context
): Promise<Spots> {
  const { files, made, undo } = source;
  const texts = new Set(now.files.values());
  const asked = [...files.keys()].filter((path) =>
    undo ? now.files.get(path) !== files.get(path) : !texts.has(files.get(path) as string)
  );
  if (!asked.length) return [];
  const seen = await look(shell, place.live, asked, true, context);
  const spot = (path: string, given: Set<string>) =>
    spotOf(path, files.get(path) as string, { now, seen, made, given });
  const known = asked.map((path) => ({ path, ...spot(path, new Set()) }));
  const blocked = known.filter(
    ({ beside, path }) => beside && !texts.has(files.get(path) as string)
  );
  const compared = blocked.map(({ path }) => path).filter((path) => now.files.has(path));
  const old = new Map(compared.map((path) => [path, files.get(path) as string]));
  const short = await shortOf(shell, place, { ...source, files: old }, context);
  const needed = new Set(
    blocked.map(({ path }) => path).filter((path) => short.has(path) || !old.has(path))
  );
  const given = new Set<string>();
  return known
    .filter(({ path, there, beside }) => (beside ? needed.has(path) : !there))
    .map(({ path }) => [path, spot(path, given)] as const);
}

function linesFor(spots: Spots, from: string, now: Tree): string[] {
  const dirs = [...new Set(spots.map(([, { dir }]) => dir))].filter((dir) => !now.dirs.has(dir));
  const out = [...new Set(spots.flatMap(([, { evict }]) => evict ?? []))];
  return [
    ...out.map(
      (path, at) =>
        `aside ${rel('$root', parentOf(path))} "$hidden"/undone/${at} ${now.files.get(path)} ${quote(nameOf(path))}`
    ),
    ...dirs.filter(Boolean).map((dir) => `made ${rel('$root', dir)}`),
    ...spots.map(([path, { dir, name, swap }]) =>
      swap
        ? `edit ${rel('$root', dir)} ${rel(from, parentOf(path))} ${swap} ${quote(name)}`
        : `named ${rel(from, path)} ${rel('$root', inside(dir, name))}`
    ),
  ];
}

async function placed(
  shell: Shell,
  place: Place,
  source: Source,
  spots: Spots,
  now: Tree,
  context: Context
): Promise<string[]> {
  const free = spots.filter(([, { evict, swap }]) => !evict && !swap);
  const some = free.length ? free : spots;
  const start = 'rm -rf -- "$hidden/undone" && mkdir -p -- "$hidden/undone"';
  await asOwner(shell, place, [start], context);
  const from = source.undo ? '$hidden/back' : '$hidden/old';
  if (source.undo)
    await lentTo(
      shell,
      place,
      source,
      some.map(([path]) => path),
      context
    );
  const beside = some.flatMap(([, { dir, name, beside }]) => (beside ? [inside(dir, name)] : []));
  if (beside.length) await noteBeside(shell, place.saved, beside, context);
  await asOwner(shell, place, linesFor(some, from, now), context);
  return beside;
}

const lendOf = ({ saved }: Place) => saved.replace(SAVED, '-lent-');

async function lentTo(
  shell: Shell,
  place: Place,
  { files, from }: Source,
  paths: readonly string[],
  context: Context
): Promise<void> {
  const lend = lendOf(place);
  const modes = await savedModes(shell, place.saved, context);
  await lent(shell, { from, to: lend, owner: place.owner }, paths, context);
  const lines = [
    'rm -rf -- "$hidden/back"',
    ...copies(lend, '$hidden/back', paths),
    ...modeLines(paths.map((path) => [modes.get(path), rel('$hidden/back', path)])),
  ];
  await asOwner(shell, place, lines, context);
  const back = await tree(shell, `${place.live}/${place.name}/back`, context);
  const wrong = paths.find((path) => back.files.get(path) !== files.get(path));
  if (wrong) throw new Error(`${wrong} can't be put back`);
}

async function restored(
  shell: Shell,
  place: Place,
  source: Source,
  context: Context
): Promise<string[]> {
  const beside: string[] = [];
  for (let round = 0; round < ROUNDS; round++) {
    const now = await tree(shell, place.live, context);
    const spots = await spotsFor(shell, place, source, now, context);
    if (!spots.length) return beside;
    beside.push(...(await placed(shell, place, source, spots, now, context)));
  }
  throw new Error('some old files are still missing');
}

export async function putBack(shell: Shell, place: Place, context: Context): Promise<string[]> {
  const there = await proven(shell, place, context);
  const { files } = await savedIn(shell, place.saved, context);
  if (!there && !files.size) {
    await closed(shell, place, context);
    return [];
  }
  if (!there) await proofMade(shell, place, context);
  const made = await madeIn(shell, place.saved, context);
  const source: Source = { files, from: `${place.saved}/files`, made, undo: true };
  const beside = await restored(shell, place, source, context);
  await run(shell, `rm -rf -- ${quote(lendOf(place))}`, context);
  await removed(shell, place, context);
  return beside;
}

export async function settleHidden(
  shell: Shell,
  hidden: Place,
  context: Context
): Promise<string[]> {
  const place = { ...hidden, proof: hidden.name };
  if (!(await proven(shell, place, context))) {
    await closed(shell, place, context);
    return [];
  }
  const from = `${place.live}/${place.name}/old`;
  const old = (await treeIf(shell, from, context))?.files ?? new Map<string, string>();
  const saved = (await savedIn(shell, place.saved, context)).files;
  const files = new Map([...old].filter(([path, hash]) => saved.get(path) !== hash));
  const source: Source = { files, from, made: new Set(), undo: false };
  const beside = files.size ? await restored(shell, place, source, context) : [];
  await removed(shell, place, context);
  return beside;
}

export async function tidied(shell: Shell, place: Place, context: Context): Promise<void> {
  const own = { ...place, proof: place.name };
  if (await proven(shell, own, context, true)) await removed(shell, own, context);
  else await closed(shell, own, context);
}

export async function returned(shell: Shell, place: Place, context: Context): Promise<void> {
  const old = await treeIf(shell, `${place.live}/${place.name}/old`, context);
  const paths = [...(old?.files.keys() ?? [])];
  if (!paths.length) return;
  const seen = await look(shell, place.live, paths, true, context);
  const taken = (at: string) => seen.files.has(at) || seen.others.has(at) || seen.answers.has(at);
  const free = paths.filter((path) => {
    if (seen.dirs.has(path)) return false;
    for (let at = path; at; at = parentOf(at)) if (taken(at)) return false;
    return true;
  });
  const dirs = [...new Set(free.map(parentOf))].filter((dir) => dir && !seen.dirs.has(dir));
  const lines = [
    ...dirs.map((dir) => `made ${rel('$root', dir)}`),
    ...free.map((path) => `named ${rel('$hidden/old', path)} ${rel('$root', path)}`),
  ];
  await asOwner(shell, place, lines, context);
}
