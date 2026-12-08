import type { Context } from '@earendil-works/chord/context';
import { defineDoc } from '@earendil-works/pi-durable';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { boundedDeltas } from '../checkpoints.ts';
import type { EnvTargetLike } from '../kernel/env.ts';
import type { LickEvent } from '../licks/licks.ts';
import type { DreamKernel } from './kernel.ts';
import type { DreamKind, Job } from './prompts.ts';

export type Outcome = {
  state: 'done' | 'unanswered' | 'skipped' | 'failed' | 'aborted';
  note: string | null;
};

export type Last = { id: string; at: number; state: Outcome['state']; note: string | null };

export type Cursor = { conversation: number; tail: number; memory: string };

export type DreamsState = {
  seq: number;
  queue: Job[];
  running: { job: Job; task: number } | null;
  cursors: Record<string, Cursor>;
  memory: Record<string, string>;
  told: Record<string, string>;
  last: Record<string, Last>;
};

export const DreamsDoc = defineDoc<DreamsState>({
  kind: 'slicc.dreams',
  checkpointWhen: boundedDeltas,
  version: 1,
  scope: 'session',
  initial: () => ({
    seq: 1,
    queue: [],
    running: null,
    cursors: {},
    memory: {},
    told: {},
    last: {},
  }),
});

export type DreamLicks = { deliver(event: LickEvent, context: Context): Promise<void> };

export type DreamEnv = (
  target: EnvTargetLike,
  context: Context
) => ExecutionEnv | undefined | Promise<ExecutionEnv | undefined>;

export type DreamAttach = { kernel?: DreamKernel; licks?: DreamLicks; env?: DreamEnv };

export type Queued = { cone: string; name?: string; jobs: Job[]; off: string | null };

export const CONE_CALLER = 'cone:';

export function targetOf(job: Pick<Job, 'cone' | 'kind' | 'root'>): string {
  return job.kind === 'memory' ? `${job.cone}\nmemory` : `${job.cone}\nkb\n${job.root}`;
}

export function offReason(kernel: DreamKernel | undefined): string | null {
  if (!kernel?.users) return 'this SLICC runs without kernel users';
  if (kernel.mode !== 'enforce') return `kernel users are '${kernel.mode}', not 'enforce'`;
  return null;
}

export function offLick(
  cone: string,
  name: string,
  roots: readonly string[],
  reason: string
): LickEvent {
  return {
    channel: 'fswatch',
    source: 'dreams:knowledge-bases',
    title: "Knowledge-base dreams don't run",
    text: `Cone ${name} would file what it learns into ${roots.join(', ')} when it dreams, but ${reason}.`,
    body: `A knowledge-base dream runs bash as a kernel user of its own that may write only the bundle, and only users: 'enforce' makes the kernel hold it to that. Start SLICC's kernel with users: 'enforce' to turn them on. To stop filing instead, set "dream": { "bundles": [] } in ~/.pi/agent/settings.json (or run wiki config unset root). The memory dream runs either way. The rules are in the slicc-agent README, "Dreams".`,
    target: `cone:${cone}`,
    severity: 'warn',
    eventId: `dreams\n${cone}\n${reason}`,
  };
}

export function problemLick(job: Job, problem: string): LickEvent {
  return {
    channel: 'fswatch',
    source: `dreams:${job.root}`,
    title: `A knowledge-base dream can't run: ${job.root}`,
    text: problem,
    body: `Cone ${job.name}'s dream into ${job.root} was skipped. The rules are in the slicc-agent README, "Dreams".`,
    target: `cone:${job.cone}`,
    severity: 'warn',
    eventId: `dreams\n${job.cone}\n${job.root}\n${problem}`,
  };
}

function shownTarget(job: Pick<Job, 'kind' | 'root'>): string {
  return job.kind === 'memory' ? 'memory' : `kb ${job.root}`;
}

function shownJob(job: Job): string {
  const what =
    job.kind === 'memory' ? 'its memory dream' : `a knowledge-base dream into ${job.root}`;
  return `${what} (${job.id})`;
}

export function queuedText(queued: Queued): string {
  if (!queued.name) return `there is no cone ${queued.cone}`;
  const jobs = queued.jobs.map(shownJob);
  const what = jobs.length ? `queued ${jobs.join(' and ')}` : 'nothing to dream';
  const head = `cone ${queued.cone} (${queued.name}): ${what}`;
  return queued.off ? `${head}; knowledge-base dreams don't run: ${queued.off}` : head;
}

function lastRow(target: string, last: Last): string {
  const [cone = '', kind = '', root] = target.split('\n');
  return [
    last.state,
    cone,
    shownTarget({ kind: kind as DreamKind, ...(root ? { root } : {}) }),
    new Date(last.at).toISOString(),
    (last.note ?? '').replace(/\s+/g, ' ').trim(),
  ].join('\t');
}

export function listed(doc: Readonly<DreamsState> | undefined): string {
  const rows: string[] = [];
  const running = doc?.running?.job;
  if (running) rows.push(['running', running.cone, shownTarget(running), running.id].join('\t'));
  for (const job of doc?.queue ?? [])
    rows.push(['queued', job.cone, shownTarget(job), job.id].join('\t'));
  for (const [target, last] of Object.entries(doc?.last ?? {})) rows.push(lastRow(target, last));
  return rows.length ? `${rows.join('\n')}\n` : 'no dreams yet\n';
}
