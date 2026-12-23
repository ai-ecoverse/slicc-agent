import type { Context } from '@earendil-works/chord/context';
import { quote } from '../kernel/env.ts';
import { CommandFailed, run, type Shell } from './kernel.ts';

export const COPY_SECONDS = 900;

const BATCH = 200;
const SCRIPT_SIZE = 100_000;

export const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')));

export function packed(
  texts: readonly string[],
  between: string,
  most = Number.POSITIVE_INFINITY
): string[] {
  const packs: string[][] = [];
  let size = 0;
  for (const text of texts) {
    size += text.length + 1;
    const last = packs.at(-1);
    if (last && size <= SCRIPT_SIZE && last.length < most) last.push(text);
    else {
      packs.push([text]);
      size = text.length + 1;
    }
  }
  return packs.map((pack) => pack.join(between));
}

export const batched = (
  words: readonly string[],
  line: (some: string) => string,
  most = BATCH
): string[] => packed(words, ' ', most).map(line);

export const quoted = (paths: readonly string[]) => paths.map(quote);

export async function rooted(shell: Shell, script: string, failed: string, context: Context) {
  const done = await run(shell, script, context, COPY_SECONDS);
  if (done.code !== 0) throw new CommandFailed(failed, done.err);
  return done.out;
}
