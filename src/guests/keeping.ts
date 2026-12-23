import type { Context } from '@earendil-works/chord/context';
import type { KernelClient, KernelFs } from '../kernel/client.ts';
import { quote } from '../kernel/env.ts';
import { dirname } from '../kernel/paths.ts';
import { each, type Found, readGuests, walked } from './compare.ts';
import { type CopyRecord, equal, type Was } from './folder-types.ts';
import type { Opened } from './opening.ts';
import { type Plan, type Plans, type Rooted, storeOf } from './plans.ts';
import { goneFrom } from './rows.ts';
import { baseOf, HALFWAY, isFolder } from './spots.ts';

const ALL = { listed: () => true, most: Number.POSITIVE_INFINITY };

export interface KeepingOptions {
  plans: Pick<Plans, 'read' | 'write'>;
  root: Pick<Rooted, 'run'> & { fs: Pick<Rooted['fs'], 'mkdir' | 'writeFile' | 'readdir'> };
  remove(client: KernelClient, paths: readonly string[], context: Context): Promise<void>;
}

type Keeping = { source: Opened; store: string; root: KeepingOptions['root'] };

async function carry(
  { source, store, root }: Keeping,
  { path, blocked }: Found,
  was: Was | undefined
): Promise<string | null> {
  const { fs, home, kept } = source;
  const file = blocked ? null : await readGuests(source, path);
  const read = file && !('blocked' in file) ? file : null;
  if (read ? was && equal(read, was) : blocked !== 'large' || !kept) return null;
  const end = `${store}/${path}`;
  await root.fs.mkdir(dirname(end));
  if (kept) await fs.rename(`${home}/${path}`, end);
  else if (read) await root.fs.writeFile(end, read.bytes);
  return read?.executable ? end : null;
}

async function owned(
  root: Pick<Rooted, 'run'>,
  { store, programs, uid }: { store: string; programs: readonly string[]; uid: number },
  context: Context
): Promise<void> {
  const lines = programs.map((path) => `chmod 700 -- ${quote(path)}`);
  await root.run([`chown -hR ${uid} -- ${store}`, ...lines].join(' &&\n'), context);
}

const filled = async (fs: Pick<KernelFs, 'readdir'>, dir: string): Promise<boolean> =>
  (await fs.readdir(dir).catch(() => [])).length > 0;

export async function keep(
  copy: CopyRecord,
  from: Opened,
  { plans, root, remove }: KeepingOptions,
  context: Context
): Promise<boolean> {
  const source = { ...from, home: `${from.home}/${copy.name}` };
  const store = storeOf(copy.id);
  const plan: Plan = (await plans.read(copy.id)) ?? { files: [], links: [] };
  const base = baseOf(plan, copy);
  const planned = baseOf(plan, { ...copy, done: copy.total }).files;
  const there = await isFolder(source);
  const { found } = there ? await walked(source, ALL) : { found: [] };
  const gone = plan.gone ?? (there ? goneFrom(base, found) : []);
  if (!plan.gone) await plans.write(copy.id, { ...plan, gone }, context);
  await root.fs.mkdir(store);
  const programs: string[] = [];
  await each(found, async (one) => {
    const program = await carry({ source, store, root }, one, planned.get(one.path));
    if (program) programs.push(program);
  });
  const any = await filled(root.fs, store);
  if (any && !from.kept) await owned(root, { store, programs, uid: from.uid }, context);
  context.abortSignal?.throwIfAborted();
  const left = [source.home, `${from.home}/${HALFWAY}`];
  if (from.kept) await root.run(`rm -rf -- ${left.map(quote).join(' ')}`, context);
  else {
    const links = found.filter(({ blocked }) => blocked === 'link');
    await each(links, ({ path }) => from.fs.rm(`${source.home}/${path}`, { force: true }));
    await remove(from.client, left, context);
  }
  return gone.length > 0 || any;
}
