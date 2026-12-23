import { parentOf } from './script.ts';
import type { Seen, Tree } from './trees.ts';

export type Why = 'changed' | 'name' | 'way' | 'waits' | 'unsure';

export type Step = { gone: string[]; cleared: string[]; write: string[] };

export type Plan = {
  steps: Step[];
  remove: string[];
  emptied: string[];
  left: Map<string, Why>;
};

type Way = Pick<Step, 'gone' | 'cleared'>;

export const loose = (name: string) =>
  name.normalize('NFKD').toUpperCase().toLowerCase().normalize('NFKD');

const under = (path: string, dir: string) => path.startsWith(`${dir}/`);

const deepest = (a: string, b: string) => b.split('/').length - a.split('/').length;

export function changedBy(base: Tree, made: Tree): string[] {
  const paths = new Set([...base.files.keys(), ...made.files.keys()]);
  return [...paths].filter((path) => base.files.get(path) !== made.files.get(path)).sort();
}

function twinOf(path: string, seen: Seen): string | undefined {
  const [parent, own] = [parentOf(path), loose(path)];
  const twins = [...seen.files.keys(), ...seen.dirs].filter(
    (other) => parentOf(other) === parent && loose(other) === own
  );
  return twins.length === 1 ? twins[0] : undefined;
}

function wayOf(path: string, base: Tree, seen: Seen, going: ReadonlySet<string>): Way | undefined {
  const free: Way = { gone: [], cleared: [] };
  const removed = (file: string) => (going.has(file) ? { ...free, gone: [file] } : undefined);
  const emptied = (dir: string): Way | undefined => {
    const gone = [...seen.files.keys()].filter((file) => under(file, dir));
    const dirs = [dir, ...[...seen.dirs].filter((other) => under(other, dir))];
    const stays =
      gone.some((file) => !going.has(file)) ||
      dirs.some((other) => !base.dirs.has(other)) ||
      [...seen.others].some((other) => under(other, dir));
    return stays ? undefined : { gone, cleared: dirs.sort(deepest) };
  };
  const parts = path.split('/').map((_part, at, all) => all.slice(0, at + 1).join('/'));
  const at = parts.find((part) => !seen.dirs.has(part)) ?? path;
  if (seen.files.has(at)) return at === path ? free : removed(at);
  if (seen.others.has(at)) return undefined;
  if (seen.dirs.has(at)) return emptied(at);
  if (!seen.answers.has(at)) return free;
  const twin = twinOf(at, seen);
  if (twin === undefined) return undefined;
  return seen.files.has(twin) ? removed(twin) : emptied(twin);
}

function sorted(base: Tree, made: Tree, seen: Seen, unfit: ReadonlySet<string>) {
  const [write, remove, left] = [[] as string[], [] as string[], new Map<string, Why>()];
  for (const path of changedBy(base, made)) {
    const [was, now, there] = [base, made, seen].map((tree) => tree.files.get(path));
    if (now === there) continue;
    if (there !== was) left.set(path, 'changed');
    else if (now === undefined) {
      if (made.others.has(path)) left.set(path, 'way');
      else remove.push(path);
    } else if (unfit.has(path)) left.set(path, 'name');
    else write.push(path);
  }
  return { write, remove, left };
}

function emptiedBy(base: Tree, made: Tree, seen: Seen, going: ReadonlySet<string>): string[] {
  const inside = (paths: Iterable<string>, dir: string) =>
    [...paths].filter((path) => under(path, dir));
  return [...seen.dirs]
    .filter((dir) => {
      const dirs = [dir, ...inside(seen.dirs, dir)];
      return (
        dirs.every((one) => base.dirs.has(one) && !made.dirs.has(one)) &&
        inside(seen.files.keys(), dir).every((file) => going.has(file)) &&
        !inside(seen.others, dir).length
      );
    })
    .sort(deepest);
}

function stepsOf(ways: ReadonlyMap<string, Way>): Step[] {
  const plain: Step = { gone: [], cleared: [], write: [] };
  const steps: Step[] = [];
  for (const [path, way] of ways) {
    const taken = [...way.gone, ...way.cleared];
    if (!taken.length) {
      plain.write.push(path);
      continue;
    }
    const shares = (step: Step) =>
      taken.some((one) => step.gone.includes(one) || step.cleared.includes(one));
    const joined: Step = { ...way, write: [path] };
    for (const step of steps.filter(shares)) {
      steps.splice(steps.indexOf(step), 1);
      joined.gone = [...new Set([...step.gone, ...joined.gone])];
      joined.cleared = [...new Set([...step.cleared, ...joined.cleared])].sort(deepest);
      joined.write = [...step.write, ...joined.write];
    }
    steps.push(joined);
  }
  return plain.write.length ? [plain, ...steps] : steps;
}

function withheld(
  base: Tree,
  made: Tree,
  ways: Map<string, Way>,
  left: Map<string, Why>,
  remove: readonly string[]
): void {
  for (const path of remove) left.set(path, 'waits');
  for (const [path, way] of ways)
    if (way.gone.length || way.cleared.length) {
      left.set(path, 'waits');
      ways.delete(path);
    }
  for (let settled = false; !settled; ) {
    const moved = new Set([...left.keys()].map((path) => made.files.get(path)));
    const waits = [...ways.keys()].filter((path) => moved.has(base.files.get(path) ?? ''));
    settled = !waits.length;
    for (const path of waits) {
      left.set(path, 'waits');
      ways.delete(path);
    }
  }
}

export function planOf(
  base: Tree,
  made: Tree,
  seen: Seen,
  unfit: ReadonlySet<string> = new Set()
): Plan {
  const { write, remove, left } = sorted(base, made, seen, unfit);
  const going = new Set(remove);
  const ways = new Map<string, Way>();
  for (const path of write) {
    const way = wayOf(path, base, seen, going);
    if (way) ways.set(path, way);
    else left.set(path, 'way');
  }
  if (left.size) withheld(base, made, ways, left, remove);
  const steps = stepsOf(ways);
  const first = new Set(steps.flatMap(({ gone }) => gone));
  const cleared = new Set(steps.flatMap((step) => step.cleared));
  return {
    steps,
    remove: left.size ? [] : remove.filter((path) => !first.has(path)),
    emptied: left.size ? [] : emptiedBy(base, made, seen, going).filter((dir) => !cleared.has(dir)),
    left,
  };
}
