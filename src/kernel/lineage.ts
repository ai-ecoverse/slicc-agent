import { identified } from '../approvals/attributed.ts';
import type { KernelClient, KernelProcess } from './client.ts';
import { boundedPs, PS_MS } from './jobs.ts';
import type { Around } from './presence.ts';
import { sightings, TAINT_TAG, tagsOf } from './sightings.ts';

export interface Lineage {
  agent: number | null;
  spawned: boolean;
  argv: readonly string[];
  uid?: number;
  hop?: { pid: number; uid: number };
  started?: { tag?: string };
  top?: number;
  tags: string[];
  recent: string[];
}

export interface Spawns {
  started(process: KernelProcess, owner: number, tag?: string): void;
  lineage(pid: number | null): Promise<Lineage | undefined>;
  around(listener: Around): () => void;
  look(): Promise<void>;
}

type Row = {
  pid: number;
  ppid?: number;
  pgid?: number;
  argv?: readonly string[];
  uid?: number;
  started?: number;
  tag?: string;
  tags?: readonly string[];
};

function indexed(rows: readonly Row[]): Map<number, Row> {
  const byPid = new Map<number, Row>();
  for (const row of rows) if (!byPid.has(row.pid)) byPid.set(row.pid, row);
  return byPid;
}

function hopOf(byPid: ReadonlyMap<number, Row>, start: Row): Lineage['hop'] {
  if (start.uid === undefined) return undefined;
  const visited = new Set<number>();
  for (let row = parentOf(byPid, start); row && !visited.has(row.pid); row = parentOf(byPid, row)) {
    visited.add(row.pid);
    if (row.uid !== undefined && row.uid !== start.uid) return { pid: row.pid, uid: row.uid };
  }
  return undefined;
}

function parentOf(byPid: ReadonlyMap<number, Row>, row: Row): Row | undefined {
  return row.ppid === undefined || row.ppid <= 1 ? undefined : byPid.get(row.ppid);
}

export function spawns(
  client: Pick<KernelClient, 'ps' | 'fs'>,
  warn: (message: string) => void = (message) => console.warn(message),
  bound = PS_MS
): Spawns {
  const live = new Map<number, { owner: number; tag?: string }>();
  const tagged = sightings(client, bound, undefined, (rows, at) =>
    rows.flatMap(({ pid }) => {
      const found = walk(rows, pid, at);
      const stamp = { uid: found?.uid, tags: found?.tags };
      return found?.uid === undefined || identified({ stamp }, found) ? [] : [found.uid];
    })
  );
  const groups = new Set<number>();
  const seen = (found: Lineage, row: Row) => {
    const ours = live.get(row.pid);
    if (ours || (row.pgid !== undefined && groups.has(row.pgid))) found.spawned = true;
    if (!ours || found.agent !== null) return;
    found.agent = ours.owner;
    found.started = ours.tag === undefined ? {} : { tag: ours.tag };
  };
  const walk = (rows: readonly Row[], pid: number, at: number): Lineage | undefined => {
    for (const pgid of [...groups]) if (!rows.some((row) => row.pgid === pgid)) groups.delete(pgid);
    const byPid = indexed(rows);
    const visited = new Set<number>();
    let row = byPid.get(pid);
    if (!row) return undefined;
    const hop = hopOf(byPid, row);
    const found: Lineage = {
      agent: null,
      spawned: false,
      argv: row.argv ?? [],
      ...(row.uid === undefined ? {} : { uid: row.uid }),
      ...(hop ? { hop } : {}),
      tags: tagsOf(row),
      recent: tagged.recent(pid, rows, at),
    };
    for (; row && !visited.has(row.pid); row = parentOf(byPid, row)) {
      visited.add(row.pid);
      seen(found, row);
      if (row.uid !== undefined) found.top = row.uid;
    }
    return found;
  };
  return {
    started(process, owner, tag) {
      if (tag?.startsWith(TAINT_TAG)) tagged.spawned(process, tag);
      live.set(process.pid, { owner, ...(tag === undefined ? {} : { tag }) });
      groups.add(process.pgid);
      const ended = () => live.delete(process.pid);
      process.exited.then(ended, ended);
    },
    around: tagged.around,
    look: tagged.look,
    async lineage(pid) {
      if (pid === null) return undefined;
      const at = tagged.mark();
      const rows = await boundedPs(client, warn, bound);
      if (!rows) return undefined;
      await tagged.observe(rows, at);
      return walk(rows, pid, at);
    },
  };
}
