import type { Context } from '@earendil-works/chord/context';
import { PATH } from '../changes/repo.ts';
import { shaOf } from '../files/digest.ts';
import type { KernelClient } from '../kernel/client.ts';
import { quote, SliccKernelEnv } from '../kernel/env.ts';
import type { TaggedExecOptions } from '../kernel/exec.ts';
import { dirname } from '../kernel/paths.ts';
import { type Link, sizeOf, vaultFinds } from './checking.ts';
import { codeOf, each } from './compare.ts';
import type { Target } from './into.ts';
import type { Opened } from './opening.ts';
import { type OwnersFiles, ownersFiles } from './owners.ts';
import type { Approved } from './plans.ts';
import { cleanTag } from './tags.ts';

const LINKS_AT_ONCE = 200;
const NOT_THERE = new Set<unknown>(['ENOENT', 'ENOTDIR', 'EACCES', 'EISDIR', 'ELOOP']);

export type Pair = {
  from: Target;
  to: Opened;
  root: string;
  halfway: string;
  sure(): Promise<void>;
  still(): Promise<void>;
};

export type Carried = Approved & { made: string };

async function unchanged(files: OwnersFiles, { path, sha }: Approved): Promise<Uint8Array | null> {
  try {
    const bytes = await files.read(path);
    return bytes && (await shaOf(bytes)) === sha ? bytes : null;
  } catch (error) {
    if (NOT_THERE.has(codeOf(error))) return null;
    throw error;
  }
}

export async function started(
  client: KernelClient,
  argv: string[],
  context: Context
): Promise<void> {
  const env = new SliccKernelEnv(client, { cwd: '/' });
  const options: TaggedExecOptions = { env: { PATH }, tag: cleanTag() };
  const ran = await env.exec(argv, options, context);
  if (!ran.ok) throw ran.error;
  if (ran.value.exitCode !== 0) throw new Error(`${argv[0]} exited with ${ran.value.exitCode}`);
}

export const surely = <T>(work: Promise<T>, sure: Pair['sure']): Promise<T> =>
  work.catch(async (error: unknown) => {
    await sure();
    throw error;
  });

export async function carried(
  files: readonly Approved[],
  { from, to, halfway, sure }: Pair,
  open: () => void,
  context: Context
): Promise<{ ready: Carried[]; missed: string[] }> {
  const { fs, client } = to;
  const missed: string[] = [];
  const read: (Carried & { bytes: Uint8Array })[] = [];
  const theirs = ownersFiles(from.client.fs, from.into);
  const reading = each([...files.entries()], async ([at, file]) => {
    const bytes = await unchanged(theirs, file);
    if (bytes) read.push({ ...file, bytes, made: `${halfway}/${at}` });
    else missed.push(file.path);
  });
  await surely(reading, sure);
  if (missed.length) await sure();
  open();
  const held = await vaultFinds(read, context.abortSignal);
  open();
  const ready = read.filter(({ path, secret }, at) => {
    if (held[at] && !secret) missed.push(path);
    return secret || !held[at];
  });
  context.abortSignal?.throwIfAborted();
  await fs.mkdir(halfway);
  await each(ready, ({ made, bytes }) => fs.writeFile(made, bytes));
  const programs = ready.filter(({ executable }) => executable).map(({ made }) => made);
  if (programs.length) await started(client, ['chmod', '700', '--', ...programs], context);
  return { ready: ready.map(({ bytes: _bytes, ...file }) => file), missed: missed.sort() };
}

export async function folders({ to, root }: Pair, paths: readonly string[]): Promise<void> {
  for (const dir of new Set(paths.map((path) => dirname(`${root}/${path}`))))
    await to.fs.mkdir(dir);
}

export async function finish(
  links: readonly Link[],
  { to, root, halfway }: Pair,
  context: Context
) {
  await to.fs.mkdir(root);
  const lines = links.map(({ path, target }) => {
    const [at, dir] = [`./${path}`, dirname(`./${path}`)].map(quote);
    return `mkdir -p -- ${dir} && { [ -e ${at} ] || [ -L ${at} ] || ln -s -- ${quote(target)} ${at}; }`;
  });
  for (let at = 0; at < lines.length; at += LINKS_AT_ONCE) {
    const some = lines.slice(at, at + LINKS_AT_ONCE).join('\n');
    await started(
      to.client,
      ['bash', '-c', `cd -- ${quote(root)} || exit\n${some}\ntrue`],
      context
    );
  }
  await started(to.client, ['rm', '-rf', '--', halfway], context);
}

type Then = { guest: string; browser: string };

type Full = readonly [keyof Then, string];

const FULL: Record<string, Full> = {
  EDQUOT: ['guest', "This guest's storage"],
  ENOSPC: ['browser', "This browser's own storage"],
};

const fullOf = (error: unknown) => FULL[String(codeOf(error))];

export const isFull = (error: unknown): boolean => fullOf(error) !== undefined;

const MB = 1024 * 1024;

export function fullNote(
  error: unknown,
  left: readonly { size: number }[],
  what: string,
  then: Then
): string {
  const [whose, storage] = fullOf(error) as Full;
  const missing = Math.max(1, Math.ceil(sizeOf(left) / MB)).toLocaleString('en-US');
  return `${storage} is full, so ${what} stopped: ${missing} MB more are needed. ${then[whose]}`;
}
