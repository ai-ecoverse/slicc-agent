import type { Context } from '@earendil-works/chord/context';
import { defineDoc } from '@earendil-works/pi-durable';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { boundedDeltas } from '../checkpoints.ts';
import { plain } from '../files/tell.ts';
import type { Trust } from '../files/trust.ts';
import { distinctTaints, type InheritedTaint } from '../guests/guard.ts';
import { UNKNOWN } from '../guests/tags.ts';
import type { EnvTargetLike } from '../kernel/env.ts';
import type { LickEvent } from '../licks/licks.ts';
import { type DreamKernel, UNAVAILABLE } from './kernel.ts';
import type { DreamKind, Job } from './prompts.ts';
import { LARGE_DAYS } from './settings.ts';
import { type Took, tookText } from './watch.ts';
import type { Kept } from './write.ts';

export type Outcome = {
  state: 'done' | 'unanswered' | 'skipped' | 'failed' | 'aborted';
  note: string | null;
};

export type Last = {
  id: string;
  at: number;
  state: Outcome['state'];
  note: string | null;
  again?: Job['by'];
  took?: Took;
};

export type Cursor = { conversation: number; tail: number; memory: string };

export type Large = { files: number | null; at: number };

export type DreamsState = {
  seq: number;
  queue: Job[];
  running: { job: Job; task: number } | null;
  cursors: Record<string, Cursor>;
  memory: Record<string, string>;
  start?: { id: string; hash: string | null };
  told: Record<string, string>;
  left?: Record<string, Kept[]>;
  large?: Record<string, Large>;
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

export type DreamAttach = {
  kernel?: DreamKernel;
  licks?: DreamLicks;
  env?: DreamEnv;
  trust?: Pick<Trust, 'marks'>;
};

export async function marksAt(
  { trust }: DreamAttach,
  paths: readonly string[],
  context: Context
): Promise<InheritedTaint[]> {
  const found = paths.map((path) => trust?.marks(path, context).catch(() => [UNKNOWN]) ?? []);
  return distinctTaints((await Promise.all(found)).flat());
}

export const marked = (lick: LickEvent, taints: InheritedTaint[]): LickEvent =>
  taints.length ? { ...lick, taints, followUp: true } : lick;

export type Queued = {
  cone: string;
  name?: string;
  jobs: Job[];
  off: string | null;
  cut?: string | null;
};

export const CONE_CALLER = 'cone:';

export function targetOf(job: Pick<Job, 'cone' | 'kind' | 'root'>): string {
  return job.kind === 'memory' ? `${job.cone}\nmemory` : `${job.cone}\nkb\n${job.root}`;
}

export function waits(doc: Readonly<DreamsState> | undefined, cone: string): boolean {
  return Object.entries(doc?.last ?? {}).some(
    ([target, last]) => last.again !== undefined && target.startsWith(`${cone}\n`)
  );
}

export function largeOf(
  doc: Readonly<DreamsState> | undefined,
  job: Job,
  now: number
): number | null | undefined {
  const known = doc?.large?.[targetOf(job)];
  const recent = known && now - known.at < LARGE_DAYS * 86_400_000;
  return recent && job.by !== 'hand' ? known.files : undefined;
}

export function noteLarge(doc: DreamsState, job: Job, large: Large | undefined): void {
  const { [targetOf(job)]: _, ...others } = doc.large ?? {};
  doc.large = large ? { ...others, [targetOf(job)]: large } : others;
}

export const LEFT_KEPT = 20;

const toldAt = (job: Job, kind: string) => (kind === UNAVAILABLE ? job.cone : targetOf(job));

export function noteLeft(doc: DreamsState, job: Job, left: Kept[] | undefined): void {
  const { [targetOf(job)]: _, ...others } = doc.left ?? {};
  doc.left = left ? { ...others, [targetOf(job)]: left.slice(0, LEFT_KEPT) } : others;
}

export function wasTold(doc: Readonly<DreamsState> | undefined, job: Job, kind: string): boolean {
  return (doc?.told[toldAt(job, kind)] ?? '').split('\n').includes(kind);
}

export function noteTold(doc: DreamsState, job: Job, kind: string): void {
  const at = toldAt(job, kind);
  if (!wasTold(doc, job, kind)) doc.told[at] = [doc.told[at], kind].filter(Boolean).join('\n');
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
    text: `Cone ${name} would file what it learns into ${roots.map(plain).join(', ')} when it dreams, but ${reason}.`,
    body: `A knowledge-base dream runs bash as a kernel user of its own that may write only the bundle, and only users: 'enforce' makes the kernel hold it to that. Start SLICC's kernel with users: 'enforce' to turn them on. To stop filing instead, set "dream": { "bundles": [] } in ~/.pi/agent/settings.json (or run wiki config unset root). The memory dream runs either way. The rules are in the slicc-agent README, "Dreams".`,
    target: `cone:${cone}`,
    severity: 'warn',
    eventId: `dreams\n${cone}\n${reason}`,
  };
}

export function cutLick(job: Job): LickEvent {
  return {
    ...offLick(job.cone, job.name, [job.root as string], UNAVAILABLE),
    body: `Nothing is lost: the next dream files the same turns. SLICC tries again when it starts and when the cone has been quiet; \`memory dreams\` shows how it went. The memory dream runs either way. To stop filing instead, set "dream": { "bundles": [] } in ~/.pi/agent/settings.json (or run wiki config unset root).`,
    eventId: `dreams\n${job.cone}\n${job.id}`,
  };
}

export function problemLick(job: Job, problem: string, more = false): LickEvent {
  const root = plain(job.root as string);
  const details = more ? ' `memory dreams` shows what the command said.' : '';
  return {
    channel: 'fswatch',
    source: `dreams:${root}`,
    title: `A knowledge-base dream can't run: ${root}`,
    text: plain(problem),
    body: `Cone ${job.name}'s dream into ${root} was skipped.${details} The rules are in the slicc-agent README, "Dreams".`,
    target: `cone:${job.cone}`,
    severity: 'warn',
    eventId: `dreams\n${job.cone}\n${job.id}`,
  };
}

export function waitLick(job: Job, saved: string): LickEvent {
  const root = plain(job.root as string);
  return {
    channel: 'fswatch',
    source: `dreams:${root}`,
    title: `Old files of a dream wait for their folder: ${root}`,
    text: `Another folder is at ${root} now, so the old files of a dream that didn't finish aren't put back there. They are in ${plain(saved)}/files.`,
    body: `SLICC puts them back when the right folder is there again. Dreams for the folder that is there now run as usual. To give the old files up, remove the saved folder: sudo rm -r ${plain(saved)}`,
    target: `cone:${job.cone}`,
    severity: 'warn',
    eventId: `dreams\n${job.cone}\n${saved}`,
  };
}

export function landLick(job: Job): LickEvent {
  const root = plain(job.root as string);
  return {
    channel: 'fswatch',
    source: `dreams:${root}`,
    title: `A dream couldn't write all its changes: ${root}`,
    text: `Cone ${job.name}'s dream into ${root} couldn't write all its changes.`,
    body: '`memory dreams` says what happened and where the files are as they were before. The next dream files the same turns.',
    target: `cone:${job.cone}`,
    severity: 'warn',
    eventId: `dreams\n${job.cone}\n${job.id}\nwritten`,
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
  if (queued.cut) return `${head}; knowledge-base dreams are skipped: ${queued.cut}`;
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
    ...(last.took ? [tookText(last.took)] : []),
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
