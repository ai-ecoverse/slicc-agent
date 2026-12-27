import type { Context } from '@earendil-works/chord/context';
import { quote } from '../kernel/env.ts';
import { NotBack, putBack, returned, settleHidden, tidied } from './back.ts';
import { type Copy, isOpen, lockOf, removeCopy, sealScript } from './copy.ts';
import {
  asOwner,
  copies,
  hiddenOf,
  lent,
  modeLines,
  PENDING,
  type Place,
  record,
  rel,
  removed,
  undoOf,
} from './hidden.ts';
import { run, type Shell } from './kernel.ts';
import { keepingLines } from './lines.ts';
import { landedNote } from './note.ts';
import { changedBy, loose, type Plan, planOf, type Step, unseenIn, type Why } from './plan.ts';
import { CLOSED, knows, otherFolder, proofMade, proven } from './same.ts';
import { byParent, HIDDEN, modesOf, nameOf, newSaved, RECORD, save, savedIn } from './saved.ts';
import {
  batched,
  entriesOf,
  isWhole,
  packed,
  parentOf,
  quoted,
  rooted,
  settledRead,
  stored,
} from './script.ts';
import { look, names, readTree, type Seen, type Tree, tree, treeOf, wholeTree } from './trees.ts';

const TRIES = 3;
const AT_ONCE = 25;

export type Kept = { path: string; why: Why };

export type Landed = {
  left: Kept[];
  lost: string[];
  gone: string[];
  emptied: string[];
  unchecked: string;
  beside: string[];
  pending: string;
  saved: string;
  stopped: string;
};

type Trees = { base: Tree; made: Tree; before: Tree };

type Work = Trees & { keeps: ReadonlySet<string>; modes: ReadonlyMap<string, string> };

const atOf = (copy: Pick<Copy, 'dir'>) => parentOf(copy.dir);

const hashed = (name: string, from: string, to: string, paths: readonly string[], of: Tree) =>
  byParent(paths).flatMap(([parent, some]) =>
    batched(
      some.map((path) => `${of.files.get(path)} ${quote(nameOf(path))}`),
      (few) => `${name} ${rel(from, parent)} ${rel(to, parent)} ${few}`,
      AT_ONCE
    )
  );

function stepLines({ gone, cleared, write }: Step, base: Tree, seen: Seen): string[] {
  const edits = write.filter((path) => seen.files.has(path));
  const adds = write.filter((path) => !seen.files.has(path));
  const parents = [...new Set(adds.map(parentOf))].filter((dir) => dir && !seen.dirs.has(dir));
  const freed = [...seen.answers].filter((at) =>
    adds.some((path) => path === at || path.startsWith(`${at}/`))
  );
  return [
    ...hashed('aside', '$root', '$hidden/old', gone, base),
    ...cleared.map((dir) => `safe ${rel('$root', dir)} && rmdir -- ${rel('$root', dir)}`),
    ...batched(
      freed.map((at) => rel('$root', at)),
      (some) => `freed ${some}`
    ),
    ...batched(
      parents.map((dir) => rel('$root', dir)),
      (some) => `made ${some}`
    ),
    ...hashed('edit', '$root', '$hidden/new', edits, base),
    ...byParent(adds).flatMap(([parent, some]) =>
      batched(
        quoted(some.map(nameOf)),
        (few) => `add ${rel('$root', parent)} ${rel('$hidden/new', parent)} ${few}`
      )
    ),
  ];
}

function modeOf(path: string, { base, made }: Trees, modes: ReadonlyMap<string, string>) {
  if (modes.has(path)) return modes.get(path);
  const same = [...modes.keys()].filter(
    (old) => !made.files.has(old) && base.files.get(old) === made.files.get(path)
  );
  return modes.get(same[0] ?? [...modes.keys()].find((old) => loose(old) === loose(path)) ?? '');
}

const TRY =
  'full() { case "$1" in *"o space left"*|*[Qq]uota*) echo "$1" >&2; exit 1 ;; esac; }; try() { local at dir; set -C; for at in "$@"; do dir="$hidden/new/$at"; dir=${dir%/*}; [ -d "$dir" ] || mkdir -p -- "$dir" 2>/dev/null || { full "$(mkdir -p -- "$dir" 2>&1)"; continue; }; { true > "$hidden/new/$at"; } 2>/dev/null || full "$({ true > "$hidden/new/$at"; } 2>&1)"; done; set +C; }';

async function keepsOf(
  shell: Shell,
  copy: Copy,
  { base, made, before }: Trees,
  context: Context
): Promise<Set<string>> {
  const edits = changedBy(base, made).filter(
    (path) => base.files.has(path) && made.files.has(path)
  );
  const same = edits.filter((path) => before.files.get(path) === made.files.get(path));
  const keeping = await keepingLines(shell, { from: copy.base, to: copy.dir }, edits, context);
  return new Set([...keeping, ...same]);
}

async function staged(
  shell: Shell,
  copy: Copy,
  place: Place,
  trees: Work & { live: Tree },
  context: Context
): Promise<Set<string>> {
  const { base, made, live, modes, keeps } = trees;
  const write = changedBy(base, made)
    .filter((path) => made.files.has(path) && made.files.get(path) !== live.files.get(path))
    .sort((a, b) => Number(live.files.has(b)) - Number(live.files.has(a)));
  await record(shell, place, 'settled', context);
  const start =
    'mkdir -- "$hidden" && mkdir -- "$hidden/new" "$hidden/old" "$hidden/back" && echo x > "$hidden/tried"';
  const tries = batched(quoted(write), (some) => `${TRY}\ntry ${some}`);
  await asOwner(shell, place, [start], context);
  await record(shell, place, 'hidden', context);
  await asOwner(shell, place, tries, context);
  const under = `${place.live}/${place.name}/new`;
  const taken = await names(shell, under, context);
  const fit = write.filter((path) => taken.files.has(path));
  const back = changedBy(base, made).filter(
    (path) =>
      base.files.has(path) &&
      made.files.has(path) &&
      made.files.get(path) === live.files.get(path) &&
      !keeps.has(path)
  );
  const lend = `${atOf(copy)}/back`;
  await lent(shell, { from: copy.base, to: lend, owner: copy.owner }, back, context);
  const placed = [
    ...fit.map((path) => ['new', path] as const),
    ...back.map((path) => ['back', path] as const),
  ];
  const copied = [
    ...copies(copy.dir, '$hidden/new', fit),
    ...copies(lend, '$hidden/back', back),
    ...modeLines(
      placed.map(([dir, path]) => [modeOf(path, trees, modes), rel(`$hidden/${dir}`, path)])
    ),
  ];
  await asOwner(shell, place, copied, context);
  const ready = await tree(shell, under, context);
  const returning = back.length
    ? await tree(shell, `${place.live}/${place.name}/back`, context)
    : undefined;
  const wrong =
    fit.find((path) => ready.files.get(path) !== made.files.get(path)) ??
    back.find((path) => returning?.files.get(path) !== base.files.get(path));
  if (wrong) throw new Error(`${wrong} can't be written there`);
  return new Set(write.filter((path) => !taken.files.has(path)));
}

function savedOnly(seen: Seen, { base, before }: Trees): Seen {
  const files = new Map(seen.files);
  for (const [path, hash] of files) {
    const first = before.files.get(path);
    if (first !== base.files.get(path) && first !== hash) files.set(path, 'not saved');
  }
  return { ...seen, files };
}

async function attempt(
  shell: Shell,
  copy: Copy,
  place: Place,
  trees: Work,
  context: Context
): Promise<Plan> {
  const { base, made } = trees;
  const paths = changedBy(base, made);
  const live = await look(shell, copy.live, paths, false, context);
  const unfit = await staged(shell, copy, place, { ...trees, live }, context);
  const seen = savedOnly(await look(shell, copy.live, paths, true, context), trees);
  const plan = planOf(base, made, seen, { unfit, keeps: trees.keeps });
  const steps = [
    ...hashed('edit', '$root', '$hidden/back', plan.restore, made),
    ...plan.steps.flatMap((step) => stepLines(step, base, seen)),
  ];
  await asOwner(shell, place, steps, context);
  const there = await look(shell, copy.live, paths, false, context);
  const written = plan.steps.flatMap(({ write }) => write);
  const missing =
    written.find((path) => there.files.get(path) !== made.files.get(path)) ??
    plan.restore.find((path) => there.files.get(path) !== base.files.get(path));
  if (missing) throw new Error(`${missing} isn't there as it was written`);
  const removes = [
    ...hashed('aside', '$root', '$hidden/old', plan.remove, base),
    ...plan.emptied.map(
      (dir) =>
        `safe ${rel('$root', dir)} && rmdir --ignore-fail-on-non-empty -- ${rel('$root', dir)}`
    ),
  ];
  await asOwner(shell, place, removes, context);
  return plan;
}

type Notes = {
  saved: string;
  begun: boolean;
  before: boolean;
  complete: boolean;
  undone: boolean;
  done: Landed | undefined;
};

function endOf(text: string): Landed | undefined {
  const [landed] = entriesOf(text) ?? [];
  return landed ? { ...NOTHING, ...(JSON.parse(landed) as Partial<Landed>) } : undefined;
}

async function notesOf(shell: Shell, copy: Copy, context: Context): Promise<Notes> {
  const script = [
    `[ -d ${quote(atOf(copy))} ] || exit 0; cd -- ${quote(atOf(copy))} || exit`,
    'if [ -e saved ]; then mapfile -d "" -t of < saved; saved=${of[0]}; else saved=; fi',
    'echo "$saved"',
    'for note in begun before "$saved/complete"; do if [ -e "$note" ]; then echo yes; else echo; fi; done',
    `at=${quote(`${PENDING}/${undoOf(keyOf(copy), '')}`)}"\${saved##*-}"`,
    'if [ -n "$saved" ] && [ -e "$at" ]; then mapfile -d "" -t of < "$at"; else of=("" "" "" "" "" end); fi',
    `if [ -e begun ] && ${isWhole(RECORD)} && [ "\${of[0]}" != undo ]; then echo yes; else echo; fi`,
    'if [ -e done ]; then cat -- done; fi',
  ].join('\n');
  const out = await rooted(shell, script, "the dream's notes", context);
  const [saved = '', begun, before, complete, undone, done = ''] = out.split('\n');
  return {
    saved,
    begun: !!begun,
    before: !!before,
    complete: !!complete,
    undone: !!undone,
    done: endOf(done),
  };
}

async function firstLook(shell: Shell, copy: Copy, notes: Notes, context: Context): Promise<Tree> {
  const at = quote(`${atOf(copy)}/before`);
  if (notes.before) return treeOf(await rooted(shell, `cat -- ${at}`, 'the first look', context));
  const live = await readTree(shell, copy.live, context);
  const scripts = stored(
    `${atOf(copy)}/before`,
    [...live.files].map(([path, hash]) => `${hash} ./${path}`)
  );
  for (const some of packed(scripts, '\n'))
    await rooted(shell, `set -e\n${some}`, 'the first look', context);
  return live;
}

const unseenOf = ({ base, made }: Pick<Trees, 'base' | 'made'>): Kept[] =>
  unseenIn(base, made).map((path) => ({ path, why: 'unseen' }));

type Known = ReadonlyMap<string, Why> | undefined;

const EMPTY = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

function leftOf(
  { base, made }: Pick<Trees, 'base' | 'made'>,
  after: Tree,
  known: Known
): Pick<Landed, 'left' | 'emptied'> {
  const left: Kept[] = [];
  const emptied: string[] = [];
  for (const path of changedBy(base, made)) {
    const [was, now, there] = [base, made, after].map((one) => one.files.get(path));
    if (now === there) continue;
    const text = [was, now].some((hash) => hash !== undefined && hash !== EMPTY);
    if (there === EMPTY && text) emptied.push(path);
    else left.push({ path, why: known?.get(path) ?? (there === was ? 'waits' : 'changed') });
  }
  return { left: [...left, ...unseenOf({ base, made })], emptied };
}

function checked(
  { base, made, before }: Trees,
  after: Tree,
  saved: Tree,
  plan: Plan | undefined
): Pick<Landed, 'left' | 'lost' | 'emptied'> {
  const ours = new Set([...base.files.values(), ...made.files.values()]);
  const lost = [...before.files].flatMap(([path, hash]) => {
    const now = after.files.get(path);
    const kept = now === hash || saved.files.get(path) === hash;
    return kept || (now !== undefined && !ours.has(now)) ? [] : [path];
  });
  return { ...leftOf({ base, made }, after, plan?.left), lost };
}

async function finished(
  shell: Shell,
  copy: Copy,
  trees: Trees,
  { plan, saved }: { plan: Plan | undefined; saved: string },
  context: Context
): Promise<Pick<Landed, 'left' | 'lost' | 'gone' | 'emptied'>> {
  const after = await tree(shell, copy.live, context);
  const result = checked(trees, after, await savedIn(shell, saved, context), plan);
  const { base, before } = trees;
  const known = (path: string) =>
    base.files.has(path) && base.files.get(path) === before.files.get(path);
  const files = new Map(
    result.lost.filter(known).map((path) => [path, base.files.get(path) as string])
  );
  if (files.size) {
    const modes = new Map<string, string>();
    await save(
      shell,
      { dir: saved, live: copy.live, base: copy.base, files, modes, made: oursIn(trees, files) },
      false,
      context
    );
  }
  const gone = result.lost.filter((path) => !known(path));
  return { ...result, lost: [...files.keys()], gone };
}

function oursIn({ base, made, before }: Trees, files: ReadonlyMap<string, string>): Set<string> {
  const saved = new Set(files.values());
  const others = new Set([...base.files.values(), ...before.files.values()]);
  return new Set([...made.files.values()].filter((hash) => saved.has(hash) || !others.has(hash)));
}

function originals({ base, made, before }: Trees): Map<string, string> {
  const files = new Map<string, string>();
  for (const path of changedBy(base, made)) {
    const hash = base.files.get(path);
    if (hash !== undefined && before.files.get(path) === hash) files.set(path, hash);
  }
  return files;
}

async function savedFor(shell: Shell, copy: Copy, trees: Trees, notes: Notes, context: Context) {
  const files = originals(trees);
  const changed = new Set(changedBy(trees.base, trees.made));
  const rest = new Map(
    [...trees.base.files].filter(
      ([path, hash]) => !changed.has(path) && trees.before.files.get(path) === hash
    )
  );
  const dir =
    notes.saved || (await newSaved(shell, nameOf(atOf(copy)), `${atOf(copy)}/saved`, context));
  const modes = await modesOf(shell, copy.live, [...files.keys()], context);
  if (!notes.complete)
    await save(
      shell,
      { dir, live: copy.live, base: copy.base, files, modes, made: oursIn(trees, files), rest },
      true,
      context
    );
  return { saved: dir, modes, size: files.size };
}

async function opened(shell: Shell, copy: Copy, notes: Notes, context: Context): Promise<Trees> {
  if (!(await isOpen(shell, copy, context)))
    throw new Error(copy.source ? CLOSED : 'another folder is mounted over it');
  const [base, made] = await Promise.all([
    wholeTree(shell, copy.base, context),
    wholeTree(shell, copy.dir, context),
  ]);
  if (!notes.begun) await sameAs(shell, copy, base, context);
  else {
    const place = undoing(copy, notes.saved);
    if (!(await proven(shell, place, context))) await proofMade(shell, place, context);
  }
  return { base, made, before: await firstLook(shell, copy, notes, context) };
}

async function sameAs(shell: Shell, copy: Copy, base: Tree, context: Context): Promise<void> {
  if (!copy.source || (await knows(shell, copy.live, base.files, context))) return;
  const { files } = await tree(shell, copy.live, context);
  if (base.files.size || files.size) throw await otherFolder(shell, copy, context);
}

const placeOf = (copy: Copy, name: string, saved: string): Place => ({
  ...copy,
  name,
  saved,
  lock: lockOf(copy),
  proof: undoOf(keyOf(copy), saved),
});

const keyOf = (copy: Copy) => nameOf(atOf(copy));

const undoing = (copy: Copy, saved: string) => placeOf(copy, undoOf(keyOf(copy), saved), saved);

async function hiddenPlaces(shell: Shell, copy: Copy, saved: string, context: Context) {
  const all = await hiddenOf(shell, keyOf(copy), saved, context);
  return all.map(({ name, settled }) => ({ ...placeOf(copy, name, saved), settled }));
}

async function start(
  shell: Shell,
  copy: Copy,
  base: Tree,
  saved: string,
  context: Context
): Promise<void> {
  const place = undoing(copy, saved);
  await record(shell, place, 'settled', context);
  await proofMade(shell, place, context);
  try {
    await sameAs(shell, copy, base, context);
  } catch (error) {
    await removed(shell, place, context);
    throw error;
  }
}

async function begin(shell: Shell, copy: Copy, saved: string, context: Context): Promise<void> {
  const note = `: > ${quote(`${atOf(copy)}/begun`)}`;
  await record(shell, undoing(copy, saved), 'undo', context, note);
}

async function tried(
  shell: Shell,
  copy: Copy,
  trees: Work,
  saved: string,
  context: Context
): Promise<{ plan?: Plan; stopped: string }> {
  let stopped = '';
  for (let tries = 0; tries < TRIES; tries++) {
    const name = `${HIDDEN}${keyOf(copy)}-${crypto.randomUUID().slice(0, 8)}`;
    const place = placeOf(copy, name, saved);
    const plan = await attempt(shell, copy, place, trees, context).catch((error: Error) => {
      stopped = error.message;
    });
    if (plan) return { plan, stopped: '' };
    await returned(shell, place, context);
  }
  return { stopped };
}

type Cleared = Pick<Landed, 'beside' | 'pending'>;

async function ended(
  shell: Shell,
  copy: Copy,
  result: Landed & { at: string },
  context: Context
): Promise<string> {
  const { at: saved, ...landed } = result;
  const at = `${atOf(copy)}/done`;
  try {
    const script = ['set -e', ...stored(at, [JSON.stringify(landed)])];
    await rooted(shell, script.join('\n'), "the dream's end", context);
    await record(shell, undoing(copy, saved), 'settled', context);
    return '';
  } catch (error) {
    await rooted(shell, `rm -f -- ${quote(at)}`, "the dream's end", context);
    return (error as Error).message;
  }
}

async function unsureOf(shell: Shell, copy: Copy, context: Context): Promise<Kept[]> {
  const [base, made] = await Promise.all(
    [copy.base, copy.dir].map((dir) => tree(shell, dir, context).catch(() => undefined))
  );
  return base && made ? changedBy(base, made).map((path) => ({ path, why: 'unsure' })) : [];
}

type Checkable = Pick<Landed, 'saved' | 'left' | 'emptied'> & { trees?: Trees };

async function nowIn(
  shell: Shell,
  copy: Copy,
  { saved, left, emptied, trees }: Checkable,
  context: Context
): Promise<Pick<Landed, 'left' | 'emptied'>> {
  if (!(await isOpen(shell, copy, context))) {
    const all = await hiddenPlaces(shell, copy, saved, context);
    if (all.some(({ settled }) => !settled)) throw new Error(CLOSED);
    return { left, emptied };
  }
  const base = trees?.base ?? (await wholeTree(shell, copy.base, context));
  const made = trees?.made ?? (await wholeTree(shell, copy.dir, context));
  const paths = changedBy(base, made);
  const now = await look(shell, copy.live, paths, false, context);
  const known = new Map(left.map(({ path, why }) => [path, why]));
  const unread = paths.find((path) => now.files.get(path) === 'unread' && !known.has(path));
  if (unread) throw new Error(`${unread} can't be read`);
  return leftOf({ base, made }, now, known);
}

const rechecked = (
  shell: Shell,
  copy: Copy,
  landed: Checkable,
  context: Context
): Promise<Pick<Landed, 'left' | 'emptied' | 'unchecked'>> =>
  nowIn(shell, copy, landed, context).then(
    (now) => ({ ...now, unchecked: '' }),
    ({ message }: Error) => ({ left: landed.left, emptied: landed.emptied, unchecked: message })
  );

async function endedBefore(
  shell: Shell,
  copy: Copy,
  { saved, done, undone }: Notes,
  context: Context
): Promise<Landed | undefined> {
  if (!done && !undone) return undefined;
  if (done) await record(shell, undoing(copy, saved), 'settled', context);
  const open = await isOpen(shell, copy, context).catch(() => false);
  const end = open ? await cleared(shell, copy, { saved, done: true }, context) : {};
  if (done) {
    return { ...done, ...end, ...(await rechecked(shell, copy, { ...done, saved }, context)) };
  }
  const left = await unsureOf(shell, copy, context);
  return { ...NOTHING, left, saved, stopped: STOPPED, ...end };
}

async function cleared(
  shell: Shell,
  copy: Copy,
  { saved, done }: { saved: string; done: boolean },
  context: Context
): Promise<Cleared> {
  const beside: string[] = [];
  try {
    if (!done) beside.push(...(await putBack(shell, undoing(copy, saved), context)));
    for (const { settled, ...place } of await hiddenPlaces(shell, copy, saved, context))
      if (settled) await tidied(shell, place, context).catch(() => undefined);
      else beside.push(...(await settleHidden(shell, place, context)));
    if (done) await tidied(shell, undoing(copy, saved), context).catch(() => undefined);
    return { beside, pending: '' };
  } catch (error) {
    const missing = !done || error instanceof NotBack;
    return { beside, pending: missing ? (error as Error).message : '' };
  }
}

const STOPPED = 'it was stopped';

const NOTHING: Landed = {
  left: [],
  lost: [],
  gone: [],
  emptied: [],
  unchecked: '',
  beside: [],
  pending: '',
  saved: '',
  stopped: '',
};

const settledNow = (shell: Shell, place: Place, context: Context): Promise<boolean> =>
  settledRead(() => record(shell, place, 'settled', context)).then(
    () => true,
    () => false
  );

async function safely(
  shell: Shell,
  copy: Copy,
  work: () => Promise<Landed>,
  context: Context
): Promise<Landed> {
  try {
    return await work();
  } catch (error) {
    const { saved, begun, undone, done } = await notesOf(shell, copy, context);
    if (!saved || !begun) throw error;
    if (done && (await settledNow(shell, undoing(copy, saved), context)))
      return { ...done, ...(await rechecked(shell, copy, { ...done, saved }, context)) };
    const { message } = error as Error;
    const left = await unsureOf(shell, copy, context);
    if (undone) return { ...NOTHING, left, saved, stopped: message };
    await begin(shell, copy, saved, context);
    const whole = `mkdir -p -- ${quote(saved)} && { [ -e ${quote(`${saved}/whole`)} ] || mv -T -- ${quote(copy.base)} ${quote(`${saved}/whole`)}; }`;
    await rooted(shell, whole, 'the copy of the folder', context);
    return { ...NOTHING, left, saved, stopped: message, pending: message };
  }
}

export async function writeBack(shell: Shell, copy: Copy, context: Context): Promise<Landed> {
  return safely(
    shell,
    copy,
    async () => {
      await rooted(shell, sealScript(copy), "the dream's copy", context);
      const notes = await notesOf(shell, copy, context);
      const known = await endedBefore(shell, copy, notes, context);
      if (known) return known;
      const trees = await opened(shell, copy, notes, context);
      if (!changedBy(trees.base, trees.made).length) return { ...NOTHING, left: unseenOf(trees) };
      for (const place of await hiddenPlaces(shell, copy, notes.saved, context))
        await returned(shell, place, context);
      const { saved, modes, size } = await savedFor(shell, copy, trees, notes, context);
      const keeps = await keepsOf(shell, copy, trees, context);
      if (!notes.begun) await start(shell, copy, trees.base, saved, context);
      await begin(shell, copy, saved, context);
      const work = { ...trees, modes, keeps };
      const { plan, stopped } = await tried(shell, copy, work, saved, context);
      const first = await finished(shell, copy, trees, { plan, saved }, context);
      const whole = plan !== undefined && !first.lost.length && !first.gone.length;
      const result = { ...NOTHING, ...first, saved: size + first.lost.length > 0 ? saved : '' };
      const open = whole ? await ended(shell, copy, { ...result, at: saved }, context) : '';
      const done = whole && !open;
      const end = await cleared(shell, copy, { saved, done }, context);
      const after = done
        ? { ...first, ...(await rechecked(shell, copy, { ...first, saved, trees }, context)) }
        : await finished(shell, copy, trees, { plan: undefined, saved }, context);
      const { lost, gone } = plan ? first : after;
      const some = size + end.beside.length + lost.length > 0;
      return {
        ...NOTHING,
        ...after,
        lost,
        gone,
        ...end,
        saved: some ? saved : '',
        stopped: stopped || open,
      };
    },
    context
  );
}

async function givenUp(shell: Shell, copy: Copy, context: Context): Promise<Landed> {
  const notes = await notesOf(shell, copy, context);
  const { saved } = notes;
  if (!saved || !notes.begun) return NOTHING;
  await run(shell, sealScript(copy), context);
  const known = await endedBefore(shell, copy, notes, context);
  if (known) return notes.done ? NOTHING : known;
  return safely(
    shell,
    copy,
    async () => {
      const trees = await opened(shell, copy, notes, context);
      const end = await cleared(shell, copy, { saved, done: false }, context);
      const result = await finished(shell, copy, trees, { plan: undefined, saved }, context);
      return { ...NOTHING, ...result, ...end, saved, stopped: STOPPED };
    },
    context
  );
}

export async function dropCopy(shell: Shell, copy: Copy, context: Context): Promise<string> {
  const result = await givenUp(shell, copy, context);
  await removeCopy(shell, copy, context);
  return landedNote(copy.live, result);
}
