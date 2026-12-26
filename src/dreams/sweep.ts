import type { Context } from '@earendil-works/chord/context';
import { quote } from '../kernel/env.ts';
import { putBack, settleHidden, tidied } from './back.ts';
import { isThere, placesOf, removeCopy, waitedFor } from './copy.ts';
import { isUndo, PART, PENDING, type Place } from './hidden.ts';
import { run, type Shell } from './kernel.ts';
import { CLOSED, OtherFolder } from './same.ts';
import { COPIES, HIDDEN, noteOther, RECORD } from './saved.ts';
import { COPY_SECONDS, ifThere, isWhole } from './script.ts';

export type Pending = {
  key: string;
  live: string;
  saved: string;
  why: string;
  hidden: string;
  undo: boolean;
  other: boolean;
  settled?: true;
};

type Kept = Place & { undo: boolean; settled: boolean; whole: boolean };

const lockAt = (key: string) => `${COPIES}/${key}.back.pid`;

const listing = (key: string, each: string) =>
  [
    'shopt -s dotglob nullglob',
    `for at in ${quote(PENDING)}/${quote(HIDDEN + key)}*; do name=\${at##*/} key=\${name#${HIDDEN}} key=\${key%%-*}`,
    `  ${each}`,
    'done',
  ].join('\n');

const UNLOCKED = `for lock in ${quote(COPIES)}/*.back.pid; do key=\${lock##*/} all=(${quote(PENDING)}/${HIDDEN}"\${key%.back.pid}"-*); [ \${#all[@]} -gt 0 ] || rm -f -- "$lock"; done`;

const PARTS = `for at in ${quote(PART + HIDDEN)}*; do key=\${at#${PART}${HIDDEN}} key=\${key%%-*}; echo "$key"; done`;

const LEFT = `for at in ${quote(COPIES)}/*/; do at=\${at%/} at=\${at##*/}; [[ ! "$at" =~ ^[0-9a-f]{10}$ ]] || echo "$at"; done`;

async function answer(shell: Shell, script: string, context: Context): Promise<string> {
  const { code, out, err } = await run(shell, script, context, COPY_SECONDS);
  if (code !== 0) throw new Error(err.trim() || "the old files' records can't be read");
  return out;
}

async function keptOf(shell: Shell, key: string, context: Context): Promise<Kept[]> {
  const lock = lockAt(key);
  const script = [
    `if [ -e ${quote(lock)} ]; then`,
    ...waitedFor(lock),
    `rm -f -- ${quote(lock)}; fi`,
    'shopt -s dotglob nullglob',
    `rm -f -- ${quote(`${PART}${HIDDEN}${key}-`)}*`,
    listing(
      `${key}-`,
      `mapfile -d "" -t of < "$at"; ${isWhole(RECORD)} || of=(cut "" "" "" ""); printf '%s\\0' "$name" "\${of[@]:0:${RECORD}}"`
    ),
  ].join('\n');
  const entries = (await answer(shell, script, context)).split('\0');
  const all: Kept[] = [];
  for (let at = 0; at + RECORD < entries.length; at += RECORD + 1) {
    const [name = '', state, owner = '', source = '', live = '', saved = ''] = entries.slice(at);
    all.push({
      name,
      undo: isUndo(key, name),
      settled: state === 'settled',
      whole: state !== 'cut',
      source,
      live,
      saved,
      lock,
      ...(owner ? { owner } : {}),
    });
  }
  return all.sort((a, b) => Number(b.undo) - Number(a.undo));
}

const workOf = ({ settled, undo }: Kept) => (settled ? tidied : undo ? putBack : settleHidden);

async function swept(shell: Shell, key: string, context: Context): Promise<Pending[]> {
  const left: Pending[] = [];
  const all = await keptOf(shell, key, context);
  for (const place of all) {
    const { live, saved, settled, whole, undo } = place;
    const hidden = `${live}/${place.name}`;
    if (!whole) {
      const why = `${PENDING}/${place.name}, which says where they go, can't be read; if none is missing, remove it`;
      left.push({ key, live, saved, why, hidden: '', undo: true, other: false });
      continue;
    }
    if (left.some((one) => one.saved === saved)) continue;
    let why = '';
    let other = false;
    if (await isThere(shell, place, context).catch(() => false))
      await workOf(place)(shell, place, context).catch((error: Error) => {
        why = error.message;
        other = error instanceof OtherFolder;
      });
    else why = CLOSED;
    if (settled) {
      if (why && !other) left.push({ key, live, saved, why, hidden, undo, other, settled });
      continue;
    }
    await noteOther(shell, saved, other, context);
    if (why) left.push({ key, live, saved, why, hidden, undo, other });
  }
  if (all.length) await run(shell, `rm -f -- ${quote(lockAt(key))}`, context);
  return left;
}

const heldBy = (key: string): Pending => ({
  key,
  live: '',
  saved: '',
  why: 'a dream is running',
  hidden: '',
  undo: false,
  other: false,
  settled: true,
});

const lines = new WeakMap<Shell, Map<string, Promise<unknown>>>();

export function inTurn<T>(shell: Shell, key: string, work: () => Promise<T>): Promise<T> {
  const queues = lines.get(shell) ?? new Map<string, Promise<unknown>>();
  lines.set(shell, queues);
  const next = (queues.get(key) ?? Promise.resolve()).then(work);
  queues.set(
    key,
    next.catch(() => undefined)
  );
  return next;
}

export const sweepKey = (shell: Shell, key: string, context: Context): Promise<Pending[]> =>
  inTurn(shell, key, () => swept(shell, key, context));

type Running = () => Promise<string | undefined>;

async function lookedAt(
  shell: Shell,
  key: string,
  running: Running,
  context: Context
): Promise<Pending[]> {
  const copy = await ifThere(shell, '-e', `${COPIES}/${key}`, ':', context);
  if (copy === undefined) return swept(shell, key, context);
  if ((await running()) === key) return [heldBy(key)];
  const left = await swept(shell, key, context);
  if ((await running()) !== key) await removeCopy(shell, placesOf(key), context);
  return left;
}

export async function sweepHidden(
  shell: Shell,
  context: Context,
  running: Running = async () => undefined
): Promise<Pending[]> {
  const script = [listing('', 'echo "$key"'), PARTS, LEFT, UNLOCKED].join('\n');
  const keys = new Set((await answer(shell, script, context)).split('\n').filter(Boolean));
  const unsure = (key: string) => (error: Error) => [
    { key, live: '', saved: '', why: error.message, hidden: '', undo: true, other: false },
  ];
  const all = [...keys].map((key) =>
    inTurn(shell, key, () => lookedAt(shell, key, running, context)).catch(unsure(key))
  );
  return (await Promise.all(all)).flat();
}
