import type { Context } from '@earendil-works/chord/context';
import type { KernelClient, KernelFs } from '../kernel/client.ts';
import { quote } from '../kernel/env.ts';
import { dirname } from '../kernel/paths.ts';
import { codeOf, each, type Found, type Read, readGuests, walked } from './compare.ts';
import { type CopyRecord, equal, Refusal, UNREAD, type Was } from './folder-types.ts';
import type { Opened } from './opening.ts';
import { type Plan, type Plans, type Rooted, storeOf } from './plans.ts';
import { goneFrom } from './rows.ts';
import { baseOf, HALFWAY, isFolder } from './spots.ts';

const ALL = { listed: () => true, most: Number.POSITIVE_INFINITY };

export interface KeepingOptions {
  plans: Pick<Plans, 'read' | 'write'>;
  root: Pick<Rooted, 'run'> & {
    fs: Pick<Rooted['fs'], 'mkdir' | 'writeFile' | 'readdir' | 'lstat' | 'rm'>;
  };
  start(client: KernelClient, argv: string[], context: Context): Promise<void>;
  free?(): Promise<number | undefined>;
}

type Keeping = {
  source: Opened;
  store: string;
  beside: string;
  root: KeepingOptions['root'];
  known: Map<string, NonNullable<Was>>;
  programs: string[];
  left: number;
};

const NEWER =
  "Some of this guest's files changed meanwhile, so none was removed. SLICC tries again.";

const NO_SPACE =
  "This browser's own storage is full, so SLICC can't keep what the guest changed. Nothing was removed. Make room in the browser, then SLICC goes on.";

const unread = ({ blocked }: Pick<Found, 'blocked'>): boolean => blocked === 'unreadable';

async function changedAt(
  source: Opened,
  one: Pick<Found, 'path' | 'blocked'>,
  was: Was | undefined
): Promise<Read | 'moved' | null> {
  const file = one.blocked ? { blocked: one.blocked } : await readGuests(source, one.path);
  if (!file) return null;
  if (!('blocked' in file)) return was && equal(file, was) ? null : file;
  if (unread(file) && !source.kept) throw new Refusal(UNREAD);
  return unread(file) || file.blocked === 'large' ? 'moved' : null;
}

async function write(keeping: Keeping, end: string, { bytes }: Read): Promise<void> {
  const { fs } = keeping.root;
  const had = await fs.lstat(end).catch(() => null);
  keeping.left -= bytes.length - (had?.size ?? 0);
  if (keeping.left < 0) throw new Refusal(NO_SPACE);
  await fs.writeFile(end, bytes).catch(async (error: unknown) => {
    if (!had) await fs.rm(end, { force: true }).catch(() => undefined);
    throw codeOf(error) === 'ENOSPC' ? new Refusal(NO_SPACE) : error;
  });
}

async function carry(keeping: Keeping, one: Found): Promise<void> {
  const { source, store, beside, root, known, programs } = keeping;
  const { fs, home, kept } = source;
  const { path } = one;
  const file = await changedAt(source, one, known.get(path));
  if (!file) return;
  if (!kept && file === 'moved') {
    await fs.mkdir(dirname(`${beside}/${path}`));
    return fs.rename(`${home}/${path}`, `${beside}/${path}`);
  }
  const end = `${store}/${path}`;
  await root.fs.mkdir(dirname(end));
  if (kept || file === 'moved') return fs.rename(`${home}/${path}`, end);
  await write(keeping, end, file);
  known.set(path, { sha: file.sha, executable: file.executable });
  if (file.executable) programs.push(end);
}

async function looked(source: Opened): Promise<Found[]> {
  const { found } = await walked(source, ALL);
  if (found.some(unread)) throw new Refusal(UNREAD);
  return found;
}

const filled = async (fs: Pick<KernelFs, 'readdir'>, dir: string): Promise<boolean> =>
  (await fs.readdir(dir)).length > 0;

export async function keep(
  copy: CopyRecord,
  from: Opened,
  { plans, root, start, free }: KeepingOptions,
  context: Context
): Promise<boolean> {
  const source = { ...from, home: `${from.home}/${copy.name}` };
  const store = storeOf(copy.id);
  const plan: Plan = (await plans.read(copy.id)) ?? { files: [], links: [] };
  const base = baseOf(plan, copy);
  const known = new Map<string, NonNullable<Was>>(
    baseOf(plan, { ...copy, done: copy.total }).files
  );
  const there = await isFolder(source);
  if (there && !from.kept)
    await start(from.client, ['chmod', '-R', 'u+rwX', '--', source.home], context);
  const looking = async () => (await looked(source)).filter(({ path }) => !base.beside.has(path));
  const found = there ? await looking() : [];
  const gone = plan.gone ?? (there ? goneFrom(base, found) : []);
  if (!plan.gone) await plans.write(copy.id, { ...plan, gone }, context);
  await root.fs.mkdir(store);
  const beside = `${source.home}-${copy.id.slice(0, 8)}`;
  const left = from.kept ? undefined : await free?.();
  const programs: string[] = [];
  const keeping = { source, store, beside, root, known, programs, left: left ?? Infinity };
  await each(found, async (one) => {
    context.abortSignal?.throwIfAborted();
    await carry(keeping, one);
  });
  const any = await filled(root.fs, store);
  if (programs.length)
    await root.run(programs.map((path) => `chmod 700 -- ${quote(path)}`).join(' &&\n'), context);
  for (const one of there ? await looking() : []) {
    context.abortSignal?.throwIfAborted();
    if (await changedAt(source, one, known.get(one.path))) throw new Refusal(NEWER);
  }
  const rest = [...(there ? [source.home] : []), `${from.home}/${HALFWAY}`];
  if (from.kept) await root.run(`rm -rf -- ${rest.map(quote).join(' ')}`, context);
  else {
    const links = found.filter(({ blocked }) => blocked === 'link');
    await each(links, ({ path }) => from.fs.rm(`${source.home}/${path}`, { force: true }));
    await start(from.client, ['rm', '-rf', '--', ...rest], context);
  }
  return gone.length > 0 || any;
}
