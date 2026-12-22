import type { KernelClient, KernelProcess } from './client.ts';
import { boundedPs, PS_MS } from './jobs.ts';
import {
  type Accounts,
  ANYONE,
  type Around,
  accountsOf,
  agentsOnly,
  cronHeld,
  type Held,
  merged,
  presentAt,
  type Uids,
} from './presence.ts';

export const TAINT_TAG = 'slicc-taint:';
export const CLEAN_TAG = 'slicc-clean:';

export type SeenRow = {
  pid: number;
  uid?: number;
  started?: number;
  tag?: string;
  tags?: readonly string[];
};

export interface Sightings {
  mark(): number;
  spawned(process: KernelProcess, tag: string): void;
  observe(rows: readonly SeenRow[], at: number): Promise<void>;
  recent(pid: number, rows: readonly SeenRow[], at: number): string[];
  around(listener: Around): () => void;
  look(): Promise<void>;
}

type Entry = { seen: number; gone: number | undefined; uids: Uids };

type Client = Pick<KernelClient, 'ps' | 'fs'>;

export function tagsOf(row: { tag?: string; tags?: readonly string[] }): string[] {
  if (row.tags?.length) return [...row.tags];
  return row.tag === undefined ? [] : [row.tag];
}

const taintsOf = (row: SeenRow) =>
  tagsOf(row)
    .filter((tag) => tag.startsWith(TAINT_TAG))
    .map((tag) => [tag, row.uid ?? null] as const);

const keyOf = (row: SeenRow) => `${row.pid}:${row.started ?? ''}`;

export function sightings(
  client: Client,
  poll = PS_MS,
  warn: (message: string) => void = () => undefined,
  strange: (rows: readonly SeenRow[], at: number) => readonly number[] = () => []
): Sightings {
  const entries = new Map<string, Entry>();
  const listeners = new Set<Around>();
  let told: string | undefined;
  let odd: ReadonlySet<number> = new Set();
  let looked: number | undefined;
  const tell = (from: number) => {
    if (!listeners.size) return;
    const live = [...entries].filter(([, found]) => found.gone === undefined);
    const present = presentAt(new Map(live.map(([tag, { uids }]) => [tag, uids])), odd);
    const key = JSON.stringify(present);
    if (key === told) return;
    told = key;
    for (const listener of listeners) listener(present, from);
  };
  const first = new Map<string, number>();
  let clock = 0;
  let newest = -1;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const mark = () => ++clock;
  const alive = (tag: string, at: number, uids: Uids): boolean => {
    const found = entries.get(tag);
    const known = found?.gone === undefined ? found?.uids : undefined;
    const met = !known || (!known.has(null) && [...uids].some((uid) => !known.has(uid)));
    entries.set(tag, {
      seen: Math.max(found?.seen ?? at, at),
      gone: undefined,
      uids: found && found.seen > at ? found.uids : uids,
    });
    return met;
  };
  const stamp = (rows: readonly SeenRow[], at: number) => {
    const keys = new Set(rows.map(keyOf));
    for (const key of keys) first.set(key, Math.min(first.get(key) ?? at, at));
    if (at < newest) return;
    newest = at;
    for (const key of [...first.keys()]) if (!keys.has(key)) first.delete(key);
  };
  const noticed = (rows: readonly SeenRow[], at: number, held: Held | null): boolean => {
    const carried: Held = new Map([...(held ?? [])].map(([tag, uids]) => [tag, new Set(uids)]));
    for (const [tag, uid] of rows.flatMap(taintsOf)) merged(carried, tag, uid);
    let met = false;
    for (const [tag, uids] of carried) met = alive(tag, at, uids) || met;
    for (const [tag, found] of entries) {
      if (carried.has(tag)) continue;
      if (!held) met = alive(tag, at, found.uids) || met;
      else if (found.gone === undefined && found.seen < at) found.gone = at;
    }
    return met;
  };
  const strangers = (rows: readonly SeenRow[], at: number, accounts: Accounts | null): boolean => {
    if (at !== newest || !listeners.size) return false;
    const before = odd;
    odd = agentsOnly(strange(rows, at), accounts);
    return [...odd].some((uid) => !before.has(uid));
  };
  const observe = async (rows: readonly SeenRow[], at: number) => {
    const accounts = await accountsOf(client);
    const held = await cronHeld(client, accounts);
    const tagged = noticed(rows, at, held);
    stamp(rows, at);
    const met = strangers(rows, at, accounts) || tagged;
    const now = Date.now();
    tell((met ? looked : undefined) ?? now);
    looked = now;
    const waiting =
      odd.size > 0 ||
      [...entries].some(([tag, found]) => found.gone === undefined && !held?.has(tag));
    if (waiting && held && timer === undefined) timer = setTimeout(tick, poll);
  };
  const fresh = async () => {
    const at = mark();
    const rows = await boundedPs(client, warn, poll);
    if (rows) await observe(rows, at).catch(() => undefined);
  };
  function tick() {
    timer = undefined;
    void fresh();
  }
  return {
    mark,
    spawned(process, tag) {
      const known = entries.get(tag);
      alive(
        tag,
        mark(),
        known?.gone === undefined && known ? new Set([...known.uids, null]) : ANYONE
      );
      if (told !== undefined) {
        tell(Date.now());
        void fresh();
      }
      const ended = () => void fresh();
      process.exited.then(ended, ended);
    },
    observe,
    recent(pid, rows, at) {
      const row = rows.find((candidate) => candidate.pid === pid);
      const since = (row && first.get(keyOf(row))) ?? at;
      return [...entries]
        .filter(([, found]) => found.gone === undefined || found.gone >= since)
        .map(([tag]) => tag);
    },
    around(listener) {
      listeners.add(listener);
      told = undefined;
      void fresh();
      return () => {
        listeners.delete(listener);
        odd = new Set();
      };
    },
    look: fresh,
  };
}
