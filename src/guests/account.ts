import type { Context } from '@earendil-works/chord/context';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { quote } from '../kernel/env.ts';
import type { Limits, UserSpec } from '../kernel/users.ts';
import { textHash } from '../memory/origin.ts';
import type { CopyRecord } from './folder-types.ts';
import type { SeatRecord } from './seats.ts';

export const SEATS_DIR = '/var/lib/slicc/agent/guests';
export const WORK: Limits = { sudo: false };
export const READS: Limits = { readonly: true, spawn: false, sudo: false };
const RELOAD = 'Reload SLICC.';
export const NEEDED = {
  'connect-sudo-false': RELOAD,
  'connect-spawn-false': RELOAD,
  'connect-readonly': RELOAD,
  'mounts-agents-only': `${RELOAD} If that doesn't help, run \`chgrp cone /mnt && chmod 750 /mnt\` in the terminal and reload again.`,
};
export const NO_NETWORK = 'connect-network-false';
const OFFLINE = "Programs a guest starts can't go online in SLICC.";

export const toolsText = (home: string, noServers: boolean, copies: string): string =>
  `Tools in this run work as a user of the guest's own, in ${home}. The owner's runs can't open that folder, but the owner can look at its files and take them over: name them in your answer, with a short summary. ${copies ? `${copies.trim()} ` : ''}\`read\` asks the owner each time it opens one of the owner's files. There is no sudo, browser, memory or scoop, and scripts in this run can't call MCP tools. ${OFFLINE.slice(0, -1)}${noServers ? ' or use local servers' : ''}, so nothing can be installed from npm or PyPI. Every program started here ends when this request ends, so nothing keeps running for later.`;

const counted = (count: number) => `${count.toLocaleString('en-US')} file${count === 1 ? '' : 's'}`;

export function copiesText(
  copies: readonly Pick<CopyRecord, 'name' | 'done' | 'total' | 'beside' | 'renewed'>[],
  home: string
): string {
  if (!copies.length) return '';
  const newer = copies.some(({ beside }) => beside)
    ? 'A file there that ends in `.owner` is the newer version of a file this guest changed: bring what it changes into theirs. '
    : '';
  const lines = copies.map(({ name, done, total, renewed }) =>
    done < total
      ? `\`${home}/${name}\` is still being copied (${done.toLocaleString('en-US')} of ${counted(total)}), so files are missing there: don't change anything in it yet.`
      : `\`${home}/${name}\` (${counted(total)})${renewed ? ", which the owner has just updated with newer files; that ended the guest's programs, so start again what is needed" : ''}.`
  );
  return `The owner copied folders for this guest, so work on them there: ${lines.join(' ')} A copy has no git history, ignored files, installed packages, very large files or files that may hold secrets. ${newer}`;
}

export function takenText(names: readonly string[], home: string): string {
  if (!names.length) return '';
  const [what, isnt] = names.length > 1 ? ['copies', "they aren't"] : ['copy', "it isn't"];
  const listed = names.map((name) => `\`${home}/${name}\``).join(', ');
  return `The owner took back the ${what} ${listed}, so ${isnt} there any more. What this guest changed there is kept for the owner. Don't make a new folder in its place.`;
}

const USER = 'guest-';
const NAMED = /^guest-[0-9a-f]{10}$/;

export type Account = { key: string; user: string; work: string; reads: string };

export const isGuest = (user: string): boolean => NAMED.test(user);

const accountAt = (key: string): Account => ({
  key,
  user: `${USER}${key}`,
  work: `guest:${key}`,
  reads: `guest:${key}:reads`,
});

export const accountOf = async (seat: string): Promise<Account> =>
  accountAt((await textHash(seat)).slice(0, 10));

export const accountNamed = (user: string): Account => accountAt(user.slice(USER.length));

export const specOf = ({ user }: Account): UserSpec => ({
  name: user,
  homeMode: 0o700,
  umask: 0o077,
});

type Files = Pick<ExecutionEnv, 'exec' | 'readTextFile'>;

export type SeatFile = Pick<SeatRecord, 'expiresAt'> & { cone: string };

export const ENDED: SeatFile = { cone: '', expiresAt: 0 };

const isFile = (value: Partial<SeatFile & { v: unknown }> | null): value is SeatFile =>
  value?.v === 1 &&
  typeof value.cone === 'string' &&
  (value.expiresAt === null || typeof value.expiresAt === 'number');

export async function readSeat(
  root: Files,
  { key }: Account,
  context: Context
): Promise<SeatFile | undefined> {
  const read = await root.readTextFile(`${SEATS_DIR}/${key}.json`, context);
  if (!read.ok) {
    if (read.error.code === 'not_found') return undefined;
    throw read.error;
  }
  try {
    const value: unknown = JSON.parse(read.value);
    return isFile(value as SeatFile) ? (value as SeatFile) : ENDED;
  } catch {
    return ENDED;
  }
}

export async function rooted(root: Files, script: string, context: Context): Promise<string> {
  let said = '';
  const options = {
    onOutput: (text: string) => {
      said += text;
    },
  };
  const ran = await root.exec(['bash', '-c', script], options, context);
  if (!ran.ok) throw ran.error;
  if (ran.value.exitCode !== 0) throw new Error(said.trim() || `exit ${ran.value.exitCode}`);
  return said;
}

export async function writeSeat(
  root: Files,
  { key }: Account,
  { cone, expiresAt }: SeatFile,
  context: Context
): Promise<void> {
  const [dir, made, file] = [SEATS_DIR, `${SEATS_DIR}/.${key}`, `${SEATS_DIR}/${key}.json`].map(
    quote
  );
  const script = [
    'set -e; umask 077',
    `mkdir -p -- ${dir}; chmod 700 -- ${dir}`,
    `printf '%s\\n' ${quote(JSON.stringify({ v: 1, cone, expiresAt }))} > ${made}`,
    `mv -fT -- ${made} ${file}`,
  ].join('\n');
  await rooted(root, script, context);
}
