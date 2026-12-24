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

const END = 'end';
const CUT = `{ echo "it couldn't be written whole" >&2; exit 1; }`;

export const claim = (lock: string) =>
  `echo $$ > ${lock}; read -r own < ${lock} && [ "$own" = $$ ] || ${CUT}`;

export function stored(
  at: string,
  entries: readonly string[],
  part: string = `${at}.part`
): string[] {
  const to = quote(part);
  return [
    `: > ${to}`,
    ...batched(quoted([...entries, END]), (some) => `printf '%s\\0' ${some} >> ${to}`),
    `mapfile -d "" -t all < ${to}; [ "\${#all[@]}" = ${entries.length + 1} ] && [ "\${all[-1]}" = ${END} ] || ${CUT}`,
    `mv -T -- ${to} ${quote(at)}`,
  ];
}

export function entriesOf(text: string): string[] | undefined {
  const entries = text.split('\0');
  return entries.pop() === '' && entries.pop() === END ? entries : undefined;
}

export const isWhole = (entries: number) => `[ "\${of[${entries}]-}" = ${END} ]`;

export async function rooted(shell: Shell, script: string, failed: string, context: Context) {
  const done = await run(shell, script, context, COPY_SECONDS);
  if (done.code !== 0) throw new CommandFailed(failed, done.err);
  return done.out;
}
