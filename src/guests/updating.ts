import type { Context } from '@earendil-works/chord/context';
import { type Carried, carried, finish, folders, isFull, type Pair, started } from './carrying.ts';
import { chunked } from './checking.ts';
import { each, landing, type Read, readGuests } from './compare.ts';
import { equal, Refusal, UNREAD } from './folder-types.ts';
import type { Approved, Plan } from './plans.ts';

const NAMES = 20;

type There = Read | 'other' | null;

export interface Updating {
  pair: Pair;
  open(): void;
  save(plan: Plan): Promise<void>;
  progress(done: number): Promise<void>;
}

const plain = ({ path, sha, size, executable, secret }: Approved): Approved => ({
  path,
  sha,
  size,
  executable,
  ...(secret ? { secret } : {}),
});

export async function updated(
  before: Plan,
  next: Plan,
  { pair, open, save, progress }: Updating,
  context: Context
): Promise<{ plan: Plan; missed: string[]; left: readonly Approved[] }> {
  const { root } = pair;
  const { fs, uid } = pair.to;
  const base = new Map(before.files.map((file) => [file.path, file]));
  const beside = new Map((before.beside ?? []).map(({ path, sha }) => [path, sha]));
  const missed: string[] = [];
  let done = 0;
  const besides = () => [...beside].map(([path, sha]) => ({ path, sha }));

  const looker = () => {
    const spot = landing(fs, root);
    return async (path: string): Promise<There> => {
      const at = await spot(path);
      if (at === 'free') return null;
      const file = at === 'file' ? await readGuests({ fs, home: root, uid }, path) : null;
      if (!file || !('blocked' in file)) return file ?? 'other';
      if (file.blocked === 'unreadable') throw new Refusal(UNREAD);
      return 'other';
    };
  };
  const untouched = (path: string, there: There): boolean => {
    const was = base.get(path);
    if (there === null) return !was;
    return there !== 'other' && was !== undefined && equal(there, was);
  };
  const nameBeside = async ({ path, sha }: Approved): Promise<string | undefined> => {
    const look = looker();
    for (let n = 1; n <= NAMES; n++) {
      const name = `${path}.owner${n === 1 ? '' : `-${n}`}`;
      const there = await look(name);
      if (there === null) return name;
      if (there !== 'other' && (there.sha === sha || there.sha === beside.get(name))) return name;
    }
    return undefined;
  };
  const put = async (file: Carried, there: There, name: string | undefined) => {
    if (name === undefined) {
      missed.push(file.path);
      await fs.rm(file.made, { force: true });
      return;
    }
    await fs.rename(file.made, `${root}/${name}`);
    const seen = there === null || there === 'other' ? null : there.sha;
    base.set(file.path, { ...plain(file), ...(name === file.path ? {} : { seen }) });
  };
  const giveRights = async (files: readonly Approved[], guests: ReadonlyMap<string, There>) => {
    const wrong = files.filter(({ path, executable }) => {
      const there = guests.get(path);
      if (!there || there === 'other') return false;
      const was = base.get(path)?.executable ?? false;
      return there.executable === was && there.executable !== executable;
    });
    for (const [mode, wanted] of [['u+x', true] as const, ['a-x', false] as const]) {
      const paths = wrong.filter(({ executable }) => executable === wanted);
      const argv = ['chmod', mode, '--', ...paths.map(({ path }) => `${root}/${path}`)];
      if (paths.length) await started(pair.to.client, argv, context);
    }
  };
  const settle = (file: Approved, there: There) => {
    const seen = base.get(file.path)?.seen;
    const same = there !== null && there !== 'other' && there.sha === file.sha;
    base.set(file.path, { ...plain(file), ...(same || seen === undefined ? {} : { seen }) });
  };
  const bring = async (files: readonly Approved[]) => {
    const look = looker();
    const guests = new Map<string, There>();
    await each(files, async ({ path }) => void guests.set(path, await look(path)));
    const { same = [], wanted = [] } = Object.groupBy(files, ({ path, sha }) => {
      const there = guests.get(path);
      const theirs = there && there !== 'other' ? there.sha : undefined;
      return sha === theirs || sha === base.get(path)?.sha ? 'same' : 'wanted';
    });
    await giveRights(same, guests);
    for (const file of same) settle(file, guests.get(file.path) as There);
    const { ready, missed: turned } = await carried(wanted, pair, open, context);
    missed.push(...turned);
    const names = new Map<Carried, string | undefined>();
    for (const file of ready) {
      const { path } = file;
      const own = untouched(path, guests.get(path) as There);
      const name = own ? path : await nameBeside(file);
      if (!own && name !== undefined) beside.set(name, file.sha);
      names.set(file, name);
    }
    await save({ ...before, beside: besides() });
    await folders(
      pair,
      [...names.values()].filter((name) => name !== undefined)
    );
    const stay = ready.filter((file) => ![undefined, file.path].includes(names.get(file)));
    await giveRights(stay, guests);
    for (const [file, name] of names) await put(file, guests.get(file.path) as There, name);
  };
  const room = (files: readonly Approved[]): Promise<boolean> =>
    bring(files).then(
      () => true,
      (error: unknown) => {
        if (isFull(error)) return false;
        throw error;
      }
    );
  const remove = async (path: string) => {
    const there = await looker()(path);
    if (there !== null && !untouched(path, there)) {
      const was = base.get(path);
      if (was) base.set(path, { ...was, gone: true });
      return;
    }
    if (there !== null) await fs.rm(`${root}/${path}`);
    base.delete(path);
  };

  for (const path of next.gone ?? []) await remove(path);
  for (const files of chunked(next.files)) {
    context.abortSignal?.throwIfAborted();
    if (!(await room(files))) break;
    done += files.length;
    await progress(done);
  }
  const left = next.files.slice(done);
  const brought = left.length ? [] : next.links;
  await finish(brought, pair, context);
  const links = [...before.links, ...brought];
  return { plan: { files: [...base.values()], links, beside: besides() }, missed, left };
}
