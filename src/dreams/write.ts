import type { Context } from '@earendil-works/chord/context';
import { quote } from '../kernel/env.ts';
import { type Copy, isOpen, lockOf, removeCopy, sealScript } from './copy.ts';
import { asOwner, HIDDEN, type Place, record, rel, settleHidden } from './hidden.ts';
import { run, type Shell } from './kernel.ts';
import { landedNote } from './note.ts';
import { changedBy, loose, type Plan, planOf, type Step, unseenIn, type Why } from './plan.ts';
import { byParent, modesOf, nameOf, newSaved, save, savedIn } from './saved.ts';
import { batched, COPY_SECONDS, packed, parentOf, quoted, rooted } from './script.ts';
import { look, names, type Seen, type Tree, tree, treeOf } from './trees.ts';

const TRIES = 3;
const AT_ONCE = 25;

export type Kept = { path: string; why: Why };

export type Landed = {
  left: Kept[];
  lost: string[];
  gone: string[];
  found: string[];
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
  'try() { local at dir; set -C; for at in "$@"; do dir="$hidden/new/$at"; dir=${dir%/*}; [ -d "$dir" ] || mkdir -p -- "$dir" 2>/dev/null || continue; { true > "$hidden/new/$at"; } 2>/dev/null || :; done; set +C; }';

const copies = (from: string, to: string, paths: readonly string[]) =>
  byParent(paths).flatMap(([parent, some]) => [
    `mkdir -p -- ${rel(to, parent)}`,
    ...batched(
      quoted(some.map((path) => `${from}/${path}`)),
      (few) => `cp -Pf -t ${rel(to, parent)} -- ${few}`
    ),
  ]);

async function lent(
  shell: Shell,
  copy: Copy,
  paths: readonly string[],
  context: Context
): Promise<void> {
  if (!paths.length) return;
  const back = quote(`${atOf(copy)}/back`);
  const lines = [
    `back=${back}`,
    'rm -rf -- "$back"',
    ...copies(copy.base, '$back', paths),
    `chown -hR -- ${quote(copy.owner ?? 'root')} "$back"`,
  ];
  for (const some of packed(lines.slice(1), '\n'))
    await rooted(shell, `set -e\numask 077\n${lines[0]}\n${some}`, 'the old text', context);
}

const KEEPS =
  'keeps() { local path; for path in "$@"; do if sort -u -- "base/$path" > lines.old && sort -u -- "bundle/$path" > lines.new && comm -23 lines.old lines.new > lines.gone && [ ! -s lines.gone ]; then printf \'keeps ./%s\\0\' "$path"; fi; done; }';

async function keepsOf(
  shell: Shell,
  copy: Copy,
  { base, made, before }: Trees,
  context: Context
): Promise<Set<string>> {
  const start = `cd -- ${quote(atOf(copy))}\nexport LC_ALL=C\n${KEEPS}`;
  const edits = changedBy(base, made).filter(
    (path) => base.files.has(path) && made.files.has(path)
  );
  const keeps = new Set(edits.filter((path) => before.files.get(path) === made.files.get(path)));
  for (const some of batched(quoted(edits), (few) => `keeps ${few}`)) {
    const { out } = await run(shell, `${start}\n${some}`, context, COPY_SECONDS);
    for (const path of treeOf(out).files.keys()) keeps.add(path);
  }
  return keeps;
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
  const note = `printf '%s\\n' ${quote(place.name)} > ${quote(`${atOf(copy)}/hidden`)}`;
  await record(shell, place, false, context, note);
  const start =
    'mkdir -- "$hidden" && mkdir -- "$hidden/new" "$hidden/old" "$hidden/back" && echo x > "$hidden/tried"';
  const tries = batched(quoted(write), (some) => `${TRY}\ntry ${some}`);
  await asOwner(shell, place, [start, ...tries], context);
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
  await lent(shell, copy, back, context);
  const placed = [
    ...fit.map((path) => ['new', path] as const),
    ...back.map((path) => ['back', path] as const),
  ];
  const byMode = new Map<string, string[]>();
  for (const [dir, path] of placed) {
    const mode = modeOf(path, trees, modes);
    if (mode) byMode.set(mode, [...(byMode.get(mode) ?? []), rel(`$hidden/${dir}`, path)]);
  }
  const copied = [
    ...copies(copy.dir, '$hidden/new', fit),
    ...copies(`${atOf(copy)}/back`, '$hidden/back', back),
    ...[...byMode].flatMap(([mode, paths]) => {
      const [bits, group] = mode.split(':');
      return batched(
        paths,
        (some) =>
          `chgrp ${group} -- ${some} 2>/dev/null || :\nchmod ${bits} -- ${some} 2>/dev/null || :`
      );
    }),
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
  const seen = await look(shell, copy.live, paths, true, context);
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

type Notes = { saved: string; hidden: string; before: boolean; complete: boolean };

async function notesOf(shell: Shell, copy: Copy, context: Context): Promise<Notes> {
  const script = [
    `cd -- ${quote(atOf(copy))} 2>/dev/null || exit 0`,
    'for note in saved hidden; do',
    '  if [ -e "$note" ]; then text=$(< "$note"); else text=; fi',
    '  echo "$text"',
    'done',
    'if [ -e before ]; then echo yes; else echo; fi',
    'if [ -e saved ] && [ -e "$(< saved)/complete" ]; then echo yes; else echo; fi',
  ].join('\n');
  const { out } = await run(shell, script, context);
  const [saved = '', hidden = '', before = '', complete = ''] = out.split('\n');
  return { saved, hidden, before: before !== '', complete: complete !== '' };
}

async function firstLook(shell: Shell, copy: Copy, notes: Notes, context: Context): Promise<Tree> {
  const at = quote(`${atOf(copy)}/before`);
  if (notes.before) return treeOf(await rooted(shell, `cat -- ${at}`, 'the first look', context));
  const live = await tree(shell, copy.live, context);
  const lines = [...live.files].map(([path, hash]) => `${hash} ./${path}`);
  const scripts = [
    `: > ${at}.part`,
    ...batched(quoted(lines), (few) => `printf '%s\\0' ${few} >> ${at}.part`),
    `mv -T -- ${at}.part ${at}`,
  ];
  for (const some of packed(scripts, '\n'))
    await rooted(shell, `set -e\n${some}`, 'the first look', context);
  return live;
}

const unseenOf = ({ base, made }: Pick<Trees, 'base' | 'made'>): Kept[] =>
  unseenIn(base, made).map((path) => ({ path, why: 'unseen' }));

function checked(
  { base, made, before }: Trees,
  after: Tree,
  saved: Tree,
  plan: Plan | undefined
): Pick<Landed, 'left' | 'lost'> {
  const ours = new Set([...base.files.values(), ...made.files.values()]);
  const lost = [...before.files].flatMap(([path, hash]) => {
    const now = after.files.get(path);
    const kept = now === hash || saved.files.get(path) === hash;
    return kept || (now !== undefined && !ours.has(now)) ? [] : [path];
  });
  const left = changedBy(base, made).flatMap((path): Kept[] => {
    const [was, now, there] = [base, made, after].map((one) => one.files.get(path));
    if (now === there) return [];
    return [{ path, why: plan?.left.get(path) ?? (there === was ? 'waits' : 'changed') }];
  });
  return { left: [...left, ...unseenOf({ base, made })], lost };
}

async function finished(
  shell: Shell,
  copy: Copy,
  trees: Trees,
  { plan, saved }: { plan: Plan | undefined; saved: string },
  context: Context
): Promise<Pick<Landed, 'left' | 'lost' | 'gone'>> {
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
      { dir: saved, live: copy.live, base: copy.base, files, modes },
      false,
      context
    );
  }
  const gone = result.lost.filter((path) => !known(path));
  return { ...result, lost: [...files.keys()], gone };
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
  const dir =
    notes.saved || (await newSaved(shell, nameOf(atOf(copy)), `${atOf(copy)}/saved`, context));
  const modes = await modesOf(shell, copy.live, [...files.keys()], context);
  if (!notes.complete)
    await save(shell, { dir, live: copy.live, base: copy.base, files, modes }, true, context);
  return { saved: dir, modes, size: files.size };
}

async function opened(shell: Shell, copy: Copy, notes: Notes, context: Context): Promise<Trees> {
  if (!(await isOpen(shell, copy, context)))
    throw new Error(copy.source ? "the folder isn't open" : 'another folder is mounted over it');
  const [base, made, before] = await Promise.all([
    tree(shell, copy.base, context),
    tree(shell, copy.dir, context),
    firstLook(shell, copy, notes, context),
  ]);
  return { base, made, before };
}

async function leftover(
  shell: Shell,
  copy: Copy,
  { saved, hidden: name }: Notes,
  context: Context
) {
  return name
    ? settleHidden(shell, { ...copy, name, saved, lock: lockOf(copy) }, true, context)
    : [];
}

async function tried(
  shell: Shell,
  copy: Copy,
  trees: Work,
  saved: string,
  context: Context
): Promise<{ plan?: Plan; stopped: string; found: string[] }> {
  const found: string[] = [];
  let stopped = '';
  for (let tries = 0; tries < TRIES; tries++) {
    const name = `${HIDDEN}${nameOf(atOf(copy))}-${crypto.randomUUID().slice(0, 8)}`;
    const place: Place = { ...copy, name, saved, lock: lockOf(copy) };
    const plan = await attempt(shell, copy, place, trees, context).catch((error: Error) => {
      stopped = error.message;
    });
    found.push(...(await settleHidden(shell, place, !plan, context)));
    if (plan) return { plan, stopped: '', found };
  }
  return { stopped, found };
}

const NOTHING: Landed = {
  left: [],
  lost: [],
  gone: [],
  found: [],
  saved: '',
  stopped: '',
};

async function safely(
  shell: Shell,
  copy: Copy,
  work: () => Promise<Landed>,
  context: Context
): Promise<Landed> {
  try {
    return await work();
  } catch (error) {
    const { saved, hidden } = await notesOf(shell, copy, context);
    if (!saved || !hidden) throw error;
    const whole = `mkdir -p -- ${quote(saved)} && { [ -e ${quote(`${saved}/whole`)} ] || mv -T -- ${quote(copy.base)} ${quote(`${saved}/whole`)}; }`;
    const base = await tree(shell, copy.base, context).catch(() => undefined);
    const made = await tree(shell, copy.dir, context).catch(() => undefined);
    await rooted(shell, whole, 'the copy of the folder', context);
    const left = base && made ? changedBy(base, made) : [];
    return {
      ...NOTHING,
      left: left.map((path) => ({ path, why: 'unsure' })),
      saved,
      stopped: (error as Error).message,
    };
  }
}

export async function writeBack(shell: Shell, copy: Copy, context: Context): Promise<Landed> {
  return safely(
    shell,
    copy,
    async () => {
      await rooted(shell, sealScript(copy), "the dream's copy", context);
      const notes = await notesOf(shell, copy, context);
      const trees = await opened(shell, copy, notes, context);
      if (!changedBy(trees.base, trees.made).length) return { ...NOTHING, left: unseenOf(trees) };
      const before = await leftover(shell, copy, notes, context);
      const { saved, modes, size } = await savedFor(shell, copy, trees, notes, context);
      const keeps = await keepsOf(shell, copy, trees, context);
      const {
        plan,
        stopped,
        found: later,
      } = await tried(shell, copy, { ...trees, modes, keeps }, saved, context);
      const result = await finished(shell, copy, trees, { plan, saved }, context);
      const found = [...before, ...later];
      const some = size + found.length + result.lost.length > 0;
      return { ...result, found, saved: some ? saved : '', stopped };
    },
    context
  );
}

async function givenUp(shell: Shell, copy: Copy, context: Context): Promise<Landed> {
  const notes = await notesOf(shell, copy, context);
  const { saved } = notes;
  if (!saved || !notes.hidden) return NOTHING;
  await run(shell, sealScript(copy), context);
  return safely(
    shell,
    copy,
    async () => {
      const trees = await opened(shell, copy, notes, context);
      const found = await leftover(shell, copy, notes, context);
      const result = await finished(shell, copy, trees, { plan: undefined, saved }, context);
      return { ...result, found, saved, stopped: 'it was stopped' };
    },
    context
  );
}

export async function dropCopy(shell: Shell, copy: Copy, context: Context): Promise<string> {
  const result = await givenUp(shell, copy, context);
  await removeCopy(shell, copy, context);
  return landedNote(copy.live, result);
}
