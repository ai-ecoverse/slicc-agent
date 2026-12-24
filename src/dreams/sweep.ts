import type { Context } from '@earendil-works/chord/context';
import { quote } from '../kernel/env.ts';
import { putBack, settleHidden } from './back.ts';
import { isOpen, waitedFor } from './copy.ts';
import { HIDDEN, PENDING, type Place, removed, undoOf } from './hidden.ts';
import { run, type Shell } from './kernel.ts';
import { COPIES } from './saved.ts';
import { COPY_SECONDS } from './script.ts';

const LOCK = `${PENDING}.pid`;

export type Pending = { key: string; live: string; saved: string; why: string; away: boolean };

type Kept = Place & { key: string; undo: boolean; settled: boolean };

const keyIn = (name: string) => name.slice(HIDDEN.length).split('-')[0] as string;

async function pendingIn(shell: Shell, context: Context): Promise<Kept[]> {
  const script = [
    'shopt -s dotglob nullglob',
    `for at in ${quote(PENDING)}/*; do name=\${at##*/} key=\${name#${HIDDEN}} key=\${key%%-*}`,
    `  [ -e ${quote(COPIES)}/"$key" ] || { printf '%s\n' "$name"; cat -- "$at"; }`,
    'done',
  ].join('\n');
  const held = `[ -e ${quote(LOCK)} ]`;
  const { code, out, err } = await run(
    shell,
    [`if ${held}; then`, ...waitedFor(LOCK), `rm -f -- ${quote(LOCK)}; fi`, script].join('\n'),
    context,
    COPY_SECONDS
  );
  if (code !== 0) throw new Error(err.trim());
  const lines = out.split('\n');
  const all: Kept[] = [];
  for (let at = 0; at + 5 < lines.length; at += 6) {
    const [name = '', state, owner = '', source = '', live = '', saved = ''] = lines.slice(at);
    const key = keyIn(name);
    const undo = name === undoOf(key);
    all.push({
      name,
      key,
      undo,
      settled: state === 'settled',
      source,
      live,
      saved,
      lock: LOCK,
      ...(owner ? { owner } : {}),
    });
  }
  return all.sort((a, b) => Number(b.undo) - Number(a.undo));
}

async function swept(shell: Shell, context: Context): Promise<Pending[]> {
  const left: Pending[] = [];
  const all = await pendingIn(shell, context);
  for (const place of all) {
    const { key, live, saved } = place;
    if (left.some((one) => one.key === key)) continue;
    if (!(await isOpen(shell, place, context).catch(() => false))) {
      if (!place.settled) left.push({ key, live, saved, why: "the folder isn't open", away: true });
      continue;
    }
    try {
      if (place.settled) await removed(shell, place, context);
      else if (place.undo) await putBack(shell, place, context);
      else await settleHidden(shell, place, context);
    } catch (error) {
      left.push({ key, live, saved, why: (error as Error).message, away: false });
    }
  }
  if (all.length) await run(shell, `rm -f -- ${quote(LOCK)}`, context);
  return left;
}

const lines = new WeakMap<Shell, Promise<Pending[]>>();

export function sweepHidden(shell: Shell, context: Context): Promise<Pending[]> {
  const before = lines.get(shell) ?? Promise.resolve([]);
  const next = before.then(() => swept(shell, context));
  lines.set(
    shell,
    next.catch(() => [])
  );
  return next;
}
