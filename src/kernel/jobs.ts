import { redacted } from '../monitor/redact.ts';
import type { KernelClient, KernelProcess } from './client.ts';

export type Job = { pid: number; pgid: number; command: string; tag?: string };

export interface Jobs {
  started(
    client: KernelClient,
    command: string,
    process: KernelProcess,
    tag?: string
  ): Promise<void>;
  list(): Job[];
  adopt(jobs: readonly Job[]): void;
  watch(listener: () => Promise<void>): () => void;
}

export const JOBS_MS = 2000;

export const PS_MS = 2000;

type Ps = Pick<KernelClient, 'ps'>;

type Row = Awaited<ReturnType<NonNullable<KernelClient['ps']>>>[number];

export function shortCommand(command: string): string {
  const lines = command.trim().split('\n');
  const first = redacted(lines[0] as string);
  return lines.length > 1 && !first.endsWith('…') ? `${first} …` : first;
}

type Warn = (message: string) => void;

const quiet: Warn = () => undefined;

export function boundedPs(
  owner: Ps,
  warn: Warn,
  bound = PS_MS
): Promise<readonly Row[] | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      warn(`slicc-agent: the process table read took over ${bound} ms, so it was skipped`);
      resolve(undefined);
    }, bound);
  });
  const read = Promise.resolve()
    .then(() => owner.ps?.())
    .catch((error: unknown) => {
      warn(`slicc-agent: the process table could not be read: ${String(error)}`);
      return undefined;
    });
  return Promise.race([read, stalled]).finally(() => clearTimeout(timer));
}

export function backgroundJobs(
  client: Ps,
  ms = JOBS_MS,
  warn: Warn = (message) => console.warn(message),
  bound = PS_MS
): Jobs {
  const jobs = new Map<number, Job & { client: Ps }>();
  const running = new Set<number>();
  const listeners = new Set<() => Promise<void>>();
  let timer: ReturnType<typeof setInterval> | undefined;
  const list = () => [...jobs.values()].map(({ client: _, ...job }) => job);
  const orphans = (table: readonly Row[], pgid: number, after: number) =>
    table.filter(
      (row) =>
        row.ppid === 1 &&
        row.pgid === pgid &&
        row.pid > after &&
        row.state !== 'Z' &&
        !running.has(row.pid) &&
        !jobs.has(row.pid)
    );
  const keep = (rows: readonly Row[], job: Omit<Job, 'pid'>, owner: Ps) => {
    for (const row of rows) jobs.set(row.pid, { ...job, pid: row.pid, client: owner });
  };
  const schedule = () => {
    const wanted = jobs.size > 0 && listeners.size > 0;
    if (wanted && !timer) timer = setInterval(() => void prune(), ms);
    if (!wanted && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  };
  const changed = async () => {
    schedule();
    await Promise.all([...listeners].map((listener) => listener()));
  };
  const sweep = (owner: Ps, table: readonly Row[]) => {
    const alive = new Set(table.filter((row) => row.state !== 'Z').map((row) => row.pid));
    let gone = false;
    for (const [pid, job] of [...jobs])
      if (job.client === owner && !alive.has(pid)) {
        gone = jobs.delete(pid);
        keep(orphans(table, job.pgid, pid), job, owner);
      }
    return gone;
  };
  async function prune(): Promise<void> {
    let gone = false;
    for (const each of new Set([...jobs.values()].map((job) => job.client))) {
      const table = await boundedPs(each, quiet, bound);
      if (table && sweep(each, table)) gone = true;
    }
    if (gone) await changed();
  }
  async function survivors(
    owner: Ps,
    command: string,
    process: KernelProcess,
    tag: string | undefined
  ): Promise<void> {
    const table = await boundedPs(owner, warn, bound);
    if (!table) return;
    const found = orphans(table, process.pgid, process.pid);
    const job = { pgid: process.pgid, command: shortCommand(command) };
    keep(found, tag === undefined ? job : { ...job, tag }, owner);
    if (sweep(owner, table) || found.length) await changed();
  }
  return {
    async started(owner, command, process, tag) {
      if (!owner.ps) return;
      running.add(process.pid);
      const ended = () => {
        running.delete(process.pid);
        return survivors(owner, command, process, tag);
      };
      await process.exited.then(ended, ended).catch(() => undefined);
    },
    list,
    adopt(adopted) {
      for (const job of adopted) if (!jobs.has(job.pid)) jobs.set(job.pid, { ...job, client });
      schedule();
    },
    watch(listener) {
      listeners.add(listener);
      schedule();
      return () => {
        listeners.delete(listener);
        schedule();
      };
    },
  };
}
