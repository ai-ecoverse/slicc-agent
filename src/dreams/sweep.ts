import type { Context } from '@earendil-works/chord/context';
import { quote } from '../kernel/env.ts';
import { putBack, settleHidden, tidied } from './back.ts';
import { isThere, waitedFor } from './copy.ts';
import { HIDDEN, isUndo, PENDING, type Place } from './hidden.ts';
import { run, type Shell } from './kernel.ts';
import { CLOSED, OtherFolder } from './same.ts';
import { COPIES, noteOther } from './saved.ts';
import { COPY_SECONDS } from './script.ts';

export type Pending = {
  key: string;
  live: string;
  saved: string;
  why: string;
  away: boolean;
  other: boolean;
};

type Kept = Place & { undo: boolean; settled: boolean };

const lockAt = (key: string) => `${COPIES}/${key}.back.pid`;

const listing = (key: string, each: string) =>
  [
    'shopt -s dotglob nullglob',
    `for at in ${quote(PENDING)}/${quote(HIDDEN + key)}*; do name=\${at##*/} key=\${name#${HIDDEN}} key=\${key%%-*}`,
    `  [ -e ${quote(COPIES)}/"$key" ] || { ${each}; }`,
    'done',
  ].join('\n');

const UNLOCKED = `for lock in ${quote(COPIES)}/*.back.pid; do key=\${lock##*/} all=(${quote(PENDING)}/${HIDDEN}"\${key%.back.pid}"-*); [ \${#all[@]} -gt 0 ] || rm -f -- "$lock"; done`;

async function answer(shell: Shell, script: string, context: Context): Promise<string[]> {
  const { code, out, err } = await run(shell, script, context, COPY_SECONDS);
  if (code !== 0) throw new Error(err.trim() || "the old files' records can't be read");
  return out.split('\n');
}

async function keptOf(shell: Shell, key: string, context: Context): Promise<Kept[]> {
  const lock = lockAt(key);
  const free = `if [ -e ${quote(lock)} ]; then\n${waitedFor(lock).join('\n')}\nrm -f -- ${quote(lock)}; fi`;
  const each = `printf '%s\n' "$name"; cat -- "$at"`;
  const lines = await answer(shell, `${free}\n${listing(`${key}-`, each)}`, context);
  const all: Kept[] = [];
  for (let at = 0; at + 5 < lines.length; at += 6) {
    const [name = '', state, owner = '', source = '', live = '', saved = ''] = lines.slice(at);
    const undo = isUndo(key, name);
    const settled = state === 'settled';
    all.push({ name, undo, settled, source, live, saved, lock, ...(owner ? { owner } : {}) });
  }
  return all.sort((a, b) => Number(b.undo) - Number(a.undo));
}

const workOf = ({ settled, undo }: Kept) => (settled ? tidied : undo ? putBack : settleHidden);

async function swept(shell: Shell, key: string, context: Context): Promise<Pending[]> {
  const left: Pending[] = [];
  const all = await keptOf(shell, key, context);
  for (const place of all) {
    const { live, saved, settled } = place;
    if (left.some((one) => one.saved === saved)) continue;
    let why = '';
    let [away, other] = [false, false];
    if (await isThere(shell, place, context).catch(() => false))
      await workOf(place)(shell, place, context).catch((error: Error) => {
        why = error.message;
        other = error instanceof OtherFolder;
        away = other || why === CLOSED;
      });
    else [why, away] = [CLOSED, true];
    if (settled) continue;
    await noteOther(shell, saved, other, context);
    if (why) left.push({ key, live, saved, why, away, other });
  }
  if (all.length) await run(shell, `rm -f -- ${quote(lockAt(key))}`, context);
  return left;
}

const lines = new WeakMap<Shell, Map<string, Promise<unknown>>>();

export function sweepKey(shell: Shell, key: string, context: Context): Promise<Pending[]> {
  const queues = lines.get(shell) ?? new Map<string, Promise<unknown>>();
  lines.set(shell, queues);
  const next = (queues.get(key) ?? Promise.resolve()).then(() => swept(shell, key, context));
  queues.set(
    key,
    next.catch(() => undefined)
  );
  return next;
}

export async function sweepHidden(shell: Shell, context: Context): Promise<Pending[]> {
  const keys = new Set(await answer(shell, `${listing('', 'echo "$key"')}\n${UNLOCKED}`, context));
  const unsure = (key: string) => (error: Error) => [
    { key, live: '', saved: '', why: error.message, away: false, other: false },
  ];
  const all = [...keys]
    .filter(Boolean)
    .map((key) => sweepKey(shell, key, context).catch(unsure(key)));
  return (await Promise.all(all)).flat();
}
