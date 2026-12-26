import type { Context } from '@earendil-works/chord/context';
import { quote } from '../kernel/env.ts';
import { CommandFailed, run, type Shell, TimedOut } from './kernel.ts';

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

export async function rooted(
  shell: Shell,
  script: string,
  failed: string,
  context: Context,
  seconds = COPY_SECONDS
) {
  const done = await run(shell, script, context, seconds);
  if (done.late) throw new TimedOut(failed, done.err);
  if (done.code !== 0) throw new CommandFailed(failed, done.err);
  return done.out;
}

export const LOOKS = 3;

export async function settledRead<T>(read: () => Promise<T>): Promise<T> {
  for (let tries = 1; ; tries++) {
    try {
      return await read();
    } catch (error) {
      if (tries === LOOKS) throw error;
    }
  }
}

const ABSENT = 3;

export const GONE =
  'gone() { local at=$1 name list; while [ -n "$at" ]; do name=${at##*/} at=${at%/*}; if list=$(ls -A -- "$at/" 2>/dev/null); then [[ $\'\\n\'"$list"$\'\\n\' != *$\'\\n\'"$name"$\'\\n\'* ]] && return; break; fi; [ ! -e "$at" ] || break; done; echo "$1: no answer" >&2; exit 1; }';

export const ifThere = (
  shell: Shell,
  kind: '-d' | '-e',
  path: string,
  then: string,
  context: Context
): Promise<string | undefined> =>
  settledRead(async () => {
    const at = quote(path);
    const script = `${GONE}\nif [ ${kind} ${at} ]; then ${then}; else gone ${at}; exit ${ABSENT}; fi`;
    const { code, out, err } = await run(shell, script, context);
    if (code === ABSENT) return undefined;
    if (code !== 0) throw new CommandFailed("SLICC couldn't look what is there", err);
    return out;
  });

export const textIf = (shell: Shell, path: string, context: Context) =>
  ifThere(shell, '-e', path, `cat -- ${quote(path)}`, context);
