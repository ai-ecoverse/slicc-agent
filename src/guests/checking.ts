import type { Context } from '@earendil-works/chord/context';
import { within } from '../dreams/paths.ts';
import { shaOf } from '../files/digest.ts';
import type { KernelFs, KernelStat } from '../kernel/client.ts';
import { basename, dirname, resolve } from '../kernel/paths.ts';
import { scrubTexts } from '../secrets/scrub.ts';
import { absent, each } from './compare.ts';
import { Refusal } from './folder-types.ts';
import type { Left, Listing } from './listing.ts';
import { MAX_SIZE, type OwnersFiles, ownersFiles } from './owners.ts';
import { keyIn, namedSecret, type Suspect } from './suspects.ts';

export type Entry = { path: string; sha: string; size: number; executable: boolean };

export type Link = { path: string; target: string };

export type Secret = Entry & { found: Suspect };

export type Checked = {
  files: Entry[];
  links: Link[];
  secrets: Secret[];
  left: Left[];
  ignored: number;
};

export const MAX_TOTAL = 500 * 1024 * 1024;
const AT_ONCE = 100;
const BYTES_AT_ONCE = 8 * 1024 * 1024;
const PEEKED = 2000;
const PEEKED_SIZE = 1024 * 1024;
const PEEKED_TOTAL = 100 * 1024 * 1024;

export const TOO_LARGE = 'This folder has more than 500 MB of files. Pick a smaller one.';

type Candidate = { path: string; size: number; executable: boolean; ignored: boolean };

export const isExecutable = ({ mode }: Pick<KernelStat, 'mode'>): boolean =>
  ((mode ?? 0) & 0o111) !== 0;

export function* chunked<T extends { size: number }>(all: readonly T[]): Generator<T[]> {
  let chunk: T[] = [];
  let bytes = 0;
  for (const one of all) {
    if (chunk.length === AT_ONCE || (chunk.length && bytes + one.size > BYTES_AT_ONCE)) {
      yield chunk;
      chunk = [];
      bytes = 0;
    }
    chunk.push(one);
    bytes += one.size;
  }
  if (chunk.length) yield chunk;
}

const same = (a: Uint8Array, b: Uint8Array): boolean =>
  a === b || (a.length === b.length && a.every((byte, at) => byte === b[at]));

export async function vaultFinds(
  files: readonly { path: string; bytes: Uint8Array }[],
  signal: AbortSignal | undefined
): Promise<boolean[]> {
  const asked = files.flatMap(({ path, bytes }): (string | Uint8Array)[] => [path, bytes]);
  const clean = await scrubTexts(asked, signal ? { signal } : {});
  return files.map(({ path, bytes }, at) => {
    const after = clean[2 * at + 1];
    return clean[2 * at] !== path || !(after instanceof Uint8Array) || !same(bytes, after);
  });
}

function suspectOf(path: string, bytes: Uint8Array): Suspect | null {
  if (keyIn(bytes)) return 'key';
  return namedSecret(basename(path)) ? 'name' : null;
}

async function linkAt(files: OwnersFiles, root: string, path: string): Promise<Link | null> {
  const target = await files.readlink(path);
  if (!target || target.startsWith('/')) return null;
  return within(resolve(dirname(`${root}/${path}`), target), root) ? { path, target } : null;
}

export const sizeOf = (files: readonly { size: number }[]): number =>
  files.reduce((sum, { size }) => sum + size, 0);

function whyOut(stat: KernelStat): Left['why'] | null {
  if (stat.isSymbolicLink) return 'link';
  if (stat.isDirectory) return 'repository';
  if (!stat.isFile) return 'special';
  return stat.size > MAX_SIZE ? 'large' : null;
}

const unasked = (path: string, { size }: KernelStat, peek: boolean): boolean =>
  !namedSecret(basename(path)) && !(peek && size <= PEEKED_SIZE);

export async function checked(
  fs: KernelFs,
  root: string,
  listing: Listing,
  { open }: { open(): void },
  { abortSignal: signal }: Context
): Promise<Checked> {
  const found: Checked = {
    files: [],
    links: [],
    secrets: [],
    left: [...listing.left],
    ignored: listing.skipped,
  };
  const files = ownersFiles(fs, root);
  const candidates: Candidate[] = [];
  const turned = new Set<string>();
  const leave = (path: string, why: Left['why'], ignored: boolean) => {
    if (ignored) found.ignored += 1;
    else found.left.push({ path, why });
  };
  const look = (ignored: boolean, peek: boolean) => async (path: string) => {
    signal?.throwIfAborted();
    const looked = await files
      .lstat(path)
      .catch((error: unknown) => absent(error, null))
      .catch(() => leave(path, 'unreadable', ignored));
    if (!looked) return;
    if ('turned' in looked) {
      if (ignored) found.ignored += 1;
      else turned.add(looked.turned);
      return;
    }
    const { stat } = looked;
    const link = stat.isSymbolicLink && !ignored ? await linkAt(files, root, path) : null;
    if (link) {
      found.links.push(link);
      return;
    }
    const why = whyOut(stat) ?? (ignored && unasked(path, stat, peek) ? 'hidden' : null);
    if (why) leave(path, why, ignored);
    else candidates.push({ path, size: stat.size, executable: isExecutable(stat), ignored });
  };
  await each(listing.files, look(false, true));
  await each(listing.ignored, look(true, listing.ignored.length <= PEEKED));
  const shown = new Set([...found.left, ...found.links].map(({ path }) => path));
  for (const path of turned) if (!shown.has(path)) leave(path, 'link', false);
  const { wanted = [], peeked = [] } = Object.groupBy(candidates, ({ path, ignored }) =>
    ignored && !namedSecret(basename(path)) ? 'peeked' : 'wanted'
  );
  if (sizeOf(wanted.filter(({ ignored }) => !ignored)) > MAX_TOTAL) throw new Refusal(TOO_LARGE);
  if (sizeOf(peeked) <= PEEKED_TOTAL) wanted.push(...peeked);
  else found.ignored += peeked.length;
  for (const chunk of chunked(wanted)) {
    signal?.throwIfAborted();
    open();
    const read: (Candidate & { bytes: Uint8Array })[] = [];
    await each(chunk, async (one) => {
      const bytes = await files.read(one.path).catch(() => null);
      if (bytes) read.push({ ...one, bytes });
      else leave(one.path, 'unreadable', one.ignored);
    });
    const held = await vaultFinds(read, signal);
    open();
    for (const [at, { path, bytes, executable, ignored }] of read.entries()) {
      const entry = { path, sha: await shaOf(bytes), size: bytes.length, executable };
      const suspect = held[at] ? 'vault' : suspectOf(path, bytes);
      if (suspect) found.secrets.push({ ...entry, found: suspect });
      else if (ignored) found.ignored += 1;
      else found.files.push(entry);
    }
  }
  return found;
}
