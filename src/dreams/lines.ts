import type { Context } from '@earendil-works/chord/context';
import { each } from '../guests/compare.ts';
import type { Shell } from './kernel.ts';

async function textAt(shell: Shell, path: string, context: Context): Promise<string> {
  const read = await shell.readBinaryFile(path, context);
  if (!read.ok) throw new Error(`${path} can't be read: ${read.error.message}`);
  return new TextDecoder('latin1').decode(read.value);
}

function linesOf(text: string): string[] {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

export async function keepingLines(
  shell: Shell,
  { from, to }: { from: string; to: string },
  paths: readonly string[],
  context: Context
): Promise<Set<string>> {
  const keeping = new Set<string>();
  await each(paths, async (path) => {
    const [old, now] = await Promise.all(
      [from, to].map((dir) => textAt(shell, `${dir}/${path}`, context).catch(() => undefined))
    );
    if (old === undefined || now === undefined) return;
    const lines = new Set(linesOf(now));
    if (linesOf(old).every((line) => lines.has(line))) keeping.add(path);
  });
  return keeping;
}

export async function containing(
  shell: Shell,
  { from, live }: { from: string; live: string },
  pairs: readonly { path: string; over: string }[],
  context: Context
): Promise<Set<string>> {
  const found = new Set<string>();
  await each(pairs, async ({ path, over }) => {
    const [old, now] = await Promise.all([
      textAt(shell, `${from}/${path}`, context),
      textAt(shell, `${live}/${over}`, context),
    ]);
    if (now.includes(old)) found.add(path);
  });
  return found;
}
