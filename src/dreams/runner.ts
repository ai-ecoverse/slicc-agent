import { type Dreams, dreamRequest } from '@ai-ecoverse/pi-durable-extras/dream';
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import {
  type ConversationId,
  defineTask,
  type JsonObject,
  type SubmissionId,
  type Task,
  type TaskId,
  type TaskRuntime,
  type Tx,
} from '@earendil-works/pi-durable';
import { distinctTaints } from '../guests/guard.ts';
import type { LickEvent } from '../licks/licks.ts';
import { textHash } from '../memory/origin.ts';
import type { Host } from '../memory/prompt.ts';
import { type Place, placeOf } from '../memory/store.ts';
import { TooLarge } from './copy.ts';
import { CommandFailed, kindOf, UNAVAILABLE, Unavailable } from './kernel.ts';
import type { DreamInput, Job } from './prompts.ts';
import { landCopy, linesSince, restoreBundle, stageBundle, tidyCopy } from './stage.ts';
import {
  cutLick,
  type DreamAttach,
  DreamsDoc,
  type DreamsState,
  type Last,
  landLick,
  largeOf,
  marked,
  marksAt,
  noteLarge,
  noteLeft,
  noteTold,
  type Outcome,
  offReason,
  problemLick,
  targetOf,
  waitLick,
  wasTold,
} from './state.ts';
import { stopwatch, type Took } from './watch.ts';

export const DREAM_RUN = 'slicc.dream-run';

export type RunState =
  | { phase: 'prepare' }
  | { phase: 'dream'; input: DreamInput; owner?: string; memory?: string; took?: Took }
  | {
      phase: 'finish';
      outcome: Outcome;
      input?: DreamInput;
      owner?: string;
      memory?: string;
      again?: true;
      told?: string;
      large?: number | null;
      took?: Took;
    };

type Runtime = TaskRuntime<Job, RunState, Outcome, object>;

export type RunnerDeps = {
  ready: Promise<Host>;
  attached(): Promise<DreamAttach>;
  dreaming: Pick<Dreams<DreamInput & JsonObject>, 'start' | 'state'>;
  sweep(context: Context): Promise<void>;
};

const background = (conversation: number) => ({
  ownership: { kind: 'conversation' as const },
  conversationId: conversation as ConversationId,
  background: true,
});

type Next = (tx: Tx, doc: DreamsState) => Promise<void>;

const ahead = (runtime: Runtime, checkpoint: RunState, context: Context) =>
  runtime.commit(() => ({ status: 'running' as const, checkpoint }), context);

const ending = (
  runtime: Runtime,
  outcome: Outcome,
  context: Context,
  more: { told?: string; large?: number | null; took?: Took } = {}
) => ahead(runtime, { phase: 'finish', outcome, ...more }, context);

async function memoryText(host: Host, place: Place, context: Context): Promise<string> {
  return (await host.files.read(place.file, context))?.text ?? '';
}

async function tellOnce(
  deps: RunnerDeps,
  runtime: Runtime,
  { job, kind, lick }: { job: Job; kind: string; lick: LickEvent },
  context: Context
) {
  if (wasTold(await runtime.snapshot(DreamsDoc, context), job, kind)) return;
  await tell(deps, job, lick, context);
}

async function tell(deps: RunnerDeps, job: Job, lick: LickEvent, context: Context) {
  const attached = await deps.attached();
  const marks = await marksAt(attached, [job.root as string], context);
  const all = distinctTaints([...(job.marks ?? []), ...marks]);
  await attached.licks?.deliver(marked(lick, all), context).catch(() => undefined);
}

async function skipped(
  deps: RunnerDeps,
  runtime: Runtime,
  job: Job,
  kept: { input?: DreamInput; owner?: string },
  context: Context
) {
  await tellOnce(deps, runtime, { job, kind: UNAVAILABLE, lick: cutLick(job) }, context);
  const outcome: Outcome = { state: 'skipped', note: UNAVAILABLE };
  return ahead(runtime, { phase: 'finish', outcome, ...kept, again: true }, context);
}

async function prepareKb(
  deps: RunnerDeps,
  runtime: Runtime,
  staging: { job: Job; host: Host; place: Place; memory: string; hash: string },
  context: Context
) {
  const { job, hash, memory } = staging;
  const watch = stopwatch();
  const attached = await deps.attached();
  const off = offReason(attached.kernel);
  if (off)
    return ending(
      runtime,
      { state: 'skipped', note: `knowledge-base dreams don't run: ${off}` },
      context
    );
  const doc = await runtime.snapshot(DreamsDoc, context);
  const cursor = doc?.cursors[targetOf(job)];
  const left = doc?.left?.[targetOf(job)];
  const from = cursor?.conversation === job.conversation ? cursor.tail : 0;
  const lines = await linesSince(staging.host, job, from, context);
  const large = largeOf(doc, job, runtime.now());
  const same = cursor ? cursor.memory === hash : !memory.trim();
  if (job.by === 'idle' && !lines.length && same)
    return ending(runtime, { state: 'skipped', note: 'nothing new since its last dream' }, context);
  const staged = await stageBundle(
    attached.kernel as NonNullable<DreamAttach['kernel']>,
    { ...staging, from, lines, watch, ...(large === undefined ? {} : { large }) },
    context
  ).catch((error: Error) => ({ problem: error.message, kind: kindOf(error), error }));
  if ('error' in staged && staged.error instanceof Unavailable)
    return skipped(deps, runtime, job, {}, context);
  if ('problem' in staged) {
    const command = 'error' in staged && staged.error instanceof CommandFailed && staged.error.what;
    const lick = problemLick(job, command || staged.problem, Boolean(command));
    await tellOnce(deps, runtime, { job, kind: staged.kind, lick }, context);
    const tooLarge =
      'error' in staged && staged.error instanceof TooLarge ? staged.error : undefined;
    const state = tooLarge && !tooLarge.copied ? 'skipped' : 'failed';
    return ending(runtime, { state, note: staged.problem }, context, {
      told: staged.kind,
      ...(state === 'failed' ? { took: watch.took() } : {}),
      ...(tooLarge?.copied ? { large: tooLarge.files } : {}),
    });
  }
  for (const saved of staged.waiting) await tell(deps, job, waitLick(job, saved), context);
  return ahead(
    runtime,
    {
      phase: 'dream',
      input: { ...staged.input, ...(left ? { left } : {}) },
      owner: staged.owner,
      memory: hash,
      took: watch.took(),
    },
    context
  );
}

async function prepare(deps: RunnerDeps, job: Job, runtime: Runtime, context: Context) {
  const host = await deps.ready;
  if (!host.agents.state().cones[job.cone])
    return ending(runtime, { state: 'skipped', note: 'the cone is gone' }, context);
  const place = placeOf(host.home, job.cone) as Place;
  const memory = await memoryText(host, place, context);
  const hash = await textHash(memory);
  if (job.kind === 'kb')
    return prepareKb(deps, runtime, { job, host, place, memory, hash }, context);
  if (!memory.trim())
    return ending(runtime, { state: 'skipped', note: 'its memory is empty' }, context);
  const known = (await runtime.snapshot(DreamsDoc, context))?.memory[job.cone];
  if (job.by === 'idle' && known === hash)
    return ending(
      runtime,
      { state: 'skipped', note: 'its memory is unchanged since its last dream' },
      context
    );
  return ahead(runtime, { phase: 'dream', input: { ...job } }, context);
}

async function interrupted(deps: RunnerDeps, host: Host, input: DreamInput, context: Context) {
  const { kernel } = await deps.attached();
  if (!kernel || !input.bundle) return false;
  const known = await deps.dreaming.state(host.harness, input.id, context);
  if (known.state === 'settled') return kernel.cut(input.bundle);
  const opened = await kernel.open(input.bundle, input.cone).catch((error: Error) => error);
  if (!(opened instanceof Unavailable) && !kernel.cut(input.bundle)) return false;
  if ('conversationId' in known)
    await (await host.harness.conversation(known.conversationId, context))?.abort(context);
  return true;
}

async function dream(
  deps: RunnerDeps,
  job: Job,
  checkpoint: Extract<RunState, { phase: 'dream' }>,
  runtime: Runtime,
  context: Context
) {
  const host = await deps.ready;
  const { input, owner } = checkpoint;
  const kept = { input, ...(owner ? { owner } : {}) };
  if (await interrupted(deps, host, input, context))
    return skipped(deps, runtime, job, kept, context);
  const started = await deps.dreaming.start(
    host.harness,
    { id: input.id, input: input as DreamInput & JsonObject },
    context
  );
  const record = await host.harness.commit(
    (tx) => tx.submissionByRequest(started.conversationId, dreamRequest(input.id)),
    context
  );
  if (record)
    await (await host.harness.submission(record.id as SubmissionId, context))?.wait(context);
  const state = await deps.dreaming.state(host.harness, input.id, context);
  const outcome: Outcome =
    state.state === 'settled'
      ? { state: state.status, note: state.note }
      : { state: 'failed', note: `the dream is ${state.state}` };
  if (input.bundle && (await deps.attached()).kernel?.cut(input.bundle))
    return skipped(deps, runtime, job, kept, context);
  return ahead(runtime, { ...checkpoint, phase: 'finish', outcome }, context);
}

const lastOf = ({ id }: Job, at: number, outcome: Outcome, took: Took | undefined): Last => ({
  id,
  at,
  ...outcome,
  ...(took ? { took } : {}),
});

async function finish(
  deps: RunnerDeps,
  task: { id: TaskId; input: Job; checkpoint: Extract<RunState, { phase: 'finish' }> },
  runtime: Runtime,
  next: Next,
  context: Context
) {
  const host = await deps.ready;
  const job = task.input;
  const { input, owner, memory, again, told, large, took } = task.checkpoint;
  const kernel = (await deps.attached()).kernel;
  await restoreBundle(kernel, input, owner);
  const { outcome, kept, problem, left } = await landCopy(kernel, input, task.checkpoint.outcome);
  if (problem) await tellOnce(deps, runtime, { job, kind: problem, lick: landLick(job) }, context);
  const dreamt = job.kind === 'memory' && outcome.state === 'done';
  const place = placeOf(host.home, job.cone) as Place;
  const after = dreamt ? await textHash(await memoryText(host, place, context)) : '';
  if (dreamt) await host.changed(context).catch(() => undefined);
  await runtime.commit(async (tx) => {
    const doc = await tx.doc(DreamsDoc);
    if (doc.running?.task === Number(task.id)) doc.running = null;
    doc.last[targetOf(job)] = {
      ...lastOf(job, runtime.now(), outcome, took),
      ...(again ? { again: job.by } : {}),
    };
    if (again) noteTold(doc, job, UNAVAILABLE);
    else if (input?.bundle) delete doc.told[job.cone];
    const kind = problem ?? told;
    if (kind) noteTold(doc, job, kind);
    else if (outcome.state === 'done') delete doc.told[targetOf(job)];
    if (outcome.state === 'done') noteLeft(doc, job, left);
    if (large !== undefined) noteLarge(doc, job, { files: large, at: runtime.now() });
    else if (outcome.state === 'done') noteLarge(doc, job, undefined);
    if (dreamt && doc.start?.id === job.id && doc.start.hash === after)
      doc.memory[job.cone] = after;
    if (job.kind === 'kb' && outcome.state === 'done' && !kept)
      doc.cursors[targetOf(job)] = {
        conversation: job.conversation,
        tail: job.tail,
        memory: memory as string,
      };
    await next(tx, doc);
    return { status: 'terminal', outcome: { status: 'completed', result: outcome } };
  }, context);
  await tidyCopy(kernel, input);
  if (input?.copy) void deps.sweep(BACKGROUND_CONTEXT).catch(() => undefined);
}

export function dreamRunner(deps: RunnerDeps) {
  const next: Next = async (tx, doc) => {
    if (doc.running) {
      const known = await tx.task(doc.running.task as TaskId);
      if (known && known.state.status !== 'terminal') return;
      doc.running = null;
    }
    const job = doc.queue.shift();
    if (!job) return;
    const id = await tx.createTask(runner, job, background(job.conversation));
    doc.running = { job, task: Number(id) };
  };
  const runner: Task<Job, RunState, Outcome, object> = defineTask<Job, RunState, Outcome>({
    name: DREAM_RUN,
    version: 1,
    initial: () => ({ phase: 'prepare' }),
    phases: {
      prepare: (task, runtime, context) => prepare(deps, task.input, runtime, context),
      dream: (task, runtime, context) =>
        dream(deps, task.input, task.state.checkpoint, runtime, context),
      finish: (task, runtime, context) =>
        finish(
          deps,
          { id: task.id, input: task.input, checkpoint: task.state.checkpoint },
          runtime,
          next,
          context
        ),
    },
    abort: async (task, runtime, context) => {
      const checkpoint = task.state.checkpoint;
      const took = checkpoint.phase === 'prepare' ? undefined : checkpoint.took;
      let outcome: Outcome = { state: 'aborted', note: null };
      if (checkpoint.phase !== 'prepare') {
        const kernel = (await deps.attached()).kernel;
        await restoreBundle(kernel, checkpoint.input, checkpoint.owner);
        outcome = (await landCopy(kernel, checkpoint.input, outcome)).outcome;
      }
      await runtime.commit(async (tx) => {
        const doc = await tx.doc(DreamsDoc);
        if (doc.running?.task === Number(task.id)) doc.running = null;
        doc.last[targetOf(task.input)] = lastOf(task.input, runtime.now(), outcome, took);
        await next(tx, doc);
        return { status: 'terminal', outcome: { status: 'aborted' } };
      }, context);
      if (checkpoint.phase === 'prepare' || !checkpoint.input?.copy) return;
      await tidyCopy((await deps.attached()).kernel, checkpoint.input);
      void deps.sweep(BACKGROUND_CONTEXT).catch(() => undefined);
    },
  });
  return { runner, next };
}
