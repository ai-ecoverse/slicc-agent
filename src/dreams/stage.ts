import type { Context } from '@earendil-works/chord/context';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ConversationId } from '@earendil-works/pi-durable';
import { quote } from '../kernel/env.ts';
import type { Line } from '../memory/extract.ts';
import { MemoryOriginDoc } from '../memory/origin.ts';
import type { Host } from '../memory/prompt.ts';
import type { Place } from '../memory/store.ts';
import {
  type Copy,
  copyOf,
  type From,
  filesIn,
  isOpen,
  makeCopy,
  mounted,
  removeCopy,
  resultAt,
  TooLarge,
} from './copy.ts';
import { PENDING } from './hidden.ts';
import {
  type Bundle,
  bundleOf,
  coneProblem,
  type DreamKernel,
  hasWiki,
  listedProblem,
  type Problem,
  reach,
  restoreScript,
  run,
  type Shell,
  SOURCES,
  TEMP,
  Unavailable,
} from './kernel.ts';
import { AGAIN, landedNote, notBack, untidy } from './note.ts';
import type { DreamInput, Job } from './prompts.ts';
import { firstTold, NotSaved, pruneSaved } from './saved.ts';
import { textIf } from './script.ts';
import { cleaned, originsMarked, transcriptOf, turnsOf } from './sources.ts';
import type { Outcome } from './state.ts';
import { inTurn, sweepKey } from './sweep.ts';
import type { Watch } from './watch.ts';
import { dropCopy, type Kept, type Landed, writeBack } from './write.ts';

type Wrote = { ok: true } | { ok: false; error: { message: string } };

export async function written(result: Promise<Wrote>): Promise<void> {
  const done = await result;
  if (!done.ok) throw new Error(done.error.message);
}

const FEWER = 0.9;

export type Staged = { input: DreamInput; owner: string; waiting: string[] } | Problem;

export type Staging = {
  job: Job;
  host: Host;
  place: Place;
  memory: string;
  from: number;
  lines: readonly Line[];
  large?: number | null;
  watch?: Watch;
};

export async function linesSince(
  host: Host,
  job: Job,
  from: number,
  context: Context
): Promise<Line[]> {
  const conversation = await host.harness.conversation(job.conversation as ConversationId, context);
  return conversation ? turnsOf(host.harness, conversation, from, job.tail, context) : [];
}

async function sourcesOf(staging: Staging, context: Context): Promise<string[]> {
  const { host, place, memory, lines } = staging;
  const origins = await host.harness.snapshot(MemoryOriginDoc, context);
  return cleaned([await originsMarked(memory, place.scope, origins), transcriptOf(lines)]);
}

type Site = {
  bundle: Bundle;
  from: From;
};

async function siteOf(
  kernel: DreamKernel,
  job: Pick<Job, 'cone' | 'name' | 'root' | 'chosen'>,
  context: Context
): Promise<Site | Problem> {
  const bundle = await bundleOf(job.root as string);
  const owned = job.chosen === 'owner';
  const shell = owned ? kernel.root : await kernel.coneEnv(job.cone);
  if (!shell)
    return { problem: `cone ${job.name}'s environment can't be resolved`, kind: 'no cone' };
  if ((await mounted(kernel.root, bundle.root, context))?.empty)
    return {
      problem: `the folder of ${bundle.root} isn't open: insert it again in Files`,
      kind: 'closed',
    };
  const reached = await reach(shell, bundle.root, context);
  if ('problem' in reached) return reached;
  const theirs = owned
    ? await listedProblem(shell, bundle.root, reached, context)
    : coneProblem(reached.root, reached.owner, job.cone);
  if (theirs) return { problem: theirs, kind: 'not its own' };
  const outside = await mounted(kernel.root, reached.root, context);
  if (outside && !owned)
    return {
      problem: `${reached.root} is a mounted folder outside SLICC: only the owner can have dreams write there, by listing it in dream.bundles`,
      kind: 'mounted',
    };
  const { root: live, owner } = reached;
  return { bundle, from: { live, source: outside?.source ?? '', owner } };
}

export async function unavailable(
  kernel: DreamKernel,
  job: Pick<Job, 'cone' | 'name' | 'root' | 'chosen'>,
  context: Context
): Promise<string | null> {
  try {
    const site = await siteOf(kernel, job, context);
    if (!('problem' in site)) await kernel.open(site.bundle, job.cone);
    return null;
  } catch (error) {
    return error instanceof Unavailable ? error.message : null;
  }
}

async function undone(kernel: DreamKernel, job: Job, { bundle, from }: Site) {
  const copy = copyOf(bundle, from);
  await restoreBundle(kernel, { ...job, bundle, real: copy.dir, copy }, from.owner);
  await dropCopy(kernel.root, copy, BACKGROUND_CONTEXT);
}

export async function stageBundle(
  kernel: DreamKernel,
  staging: Staging,
  context: Context
): Promise<Staged> {
  const { job } = staging;
  const site = await siteOf(kernel, job, context);
  if ('problem' in site) return site;
  const { bundle, from } = site;
  try {
    const env = await kernel.user(bundle, job.cone);
    await inTurn(kernel.root, bundle.key, () =>
      dropCopy(kernel.root, copyOf(bundle, from), BACKGROUND_CONTEXT)
    );
    const all = await sweepKey(kernel.root, bundle.key, BACKGROUND_CONTEXT);
    const left = all.filter(({ settled }) => !settled);
    const pending = left.find(({ other }) => !other);
    if (pending) {
      const { why, hidden, saved, undo } = pending;
      const where = saved ? ` They are in ${saved}/files.` : '';
      const said = undo
        ? `${notBack(from.live, why)}${where}`
        : untidy(from.live, why, hidden, saved);
      throw Object.assign(new Error(said), { code: 'not back' });
    }
    const { large, watch } = staging;
    if (large === null) throw new TooLarge(from.live, null, false);
    if (large !== undefined) {
      const files = await filesIn(kernel.root, from.live, context);
      if (files === null || files > large * FEWER) throw new TooLarge(from.live, files, false);
    }
    const reader = from.owner === job.cone ? await kernel.coneEnv(job.cone) : undefined;
    const copy = await makeCopy(kernel.root, bundle, from, context, reader, watch);
    const staged = await stageSources(staging, { bundle, env, owner: from.owner, copy }, context);
    const waiting: string[] = [];
    for (const { saved, other } of left)
      if (other && (await firstTold(kernel.root, saved, context))) waiting.push(saved);
    return { ...staged, waiting };
  } catch (error) {
    await undone(kernel, job, site).catch(() => undefined);
    throw error;
  }
}

type Target = {
  bundle: Bundle;
  env: Awaited<ReturnType<DreamKernel['user']>>;
  owner: string;
  copy: Copy;
};

async function stageSources(
  staging: Staging,
  { bundle, env, owner, copy }: Target,
  context: Context
): Promise<{ input: DreamInput; owner: string }> {
  const { job } = staging;
  const [marked = '', turns = ''] = await sourcesOf(staging, context);
  const dir = `${bundle.home}/${SOURCES}`;
  const config = `${bundle.home}/.config/wiki`;
  await written(env.createDir(dir, { recursive: true }, context));
  await written(env.createDir(`${bundle.home}/${TEMP}`, { recursive: true }, context));
  await written(env.writeFile(`${dir}/MEMORY.md`, marked || '(empty)\n', context));
  await written(
    env.writeFile(`${dir}/transcript.md`, turns ? `${turns}\n` : '(no turns)\n', context)
  );
  await written(env.createDir(config, { recursive: true }, context));
  await written(
    env.writeFile(`${config}/config.json`, `${JSON.stringify({ root: copy.dir })}\n`, context)
  );
  return {
    input: {
      ...job,
      from: staging.from,
      bundle,
      real: copy.dir,
      copy,
      wiki: await hasWiki(env, context),
    },
    owner,
  };
}

export async function restoreBundle(
  kernel: DreamKernel | undefined,
  input: DreamInput | undefined,
  owner: string | undefined
): Promise<void> {
  if (!kernel || !input?.bundle || !input.real || !owner) return;
  const to = input.copy ? 'root' : owner;
  await run(kernel.root, restoreScript(input.bundle, input.real, to), BACKGROUND_CONTEXT).catch(
    () => undefined
  );
  await kernel.drop(input.bundle, input.cone).catch(() => undefined);
}

export type Settled = {
  outcome: Outcome;
  kept: boolean;
  problem?: 'saving' | 'writing';
  left?: Kept[];
};

async function resultOf(
  shell: Shell,
  copy: Copy,
  id: string,
  context: Context
): Promise<Settled | undefined> {
  const text = await textIf(shell, resultAt(copy), context);
  try {
    const known = JSON.parse(text ?? '') as { id: string; settled: Settled };
    return known.id === id ? known.settled : undefined;
  } catch {
    return undefined;
  }
}

async function keepResult(
  shell: Shell,
  copy: Copy,
  id: string,
  settled: Settled,
  context: Context
): Promise<void> {
  const at = quote(resultAt(copy));
  const text = quote(JSON.stringify({ id, settled }));
  await run(shell, `printf '%s' ${text} > ${at}.part && mv -T -- ${at}.part ${at}`, context);
}

export async function tidyCopy(
  kernel: DreamKernel | undefined,
  input: DreamInput | undefined
): Promise<void> {
  if (!kernel || !input?.copy) return;
  const script = `rm -f -- ${quote(resultAt(input.copy))}; rmdir --ignore-fail-on-non-empty -- ${quote(PENDING)}`;
  await run(kernel.root, script, BACKGROUND_CONTEXT).catch(() => undefined);
}

async function movedFrom(
  kernel: DreamKernel,
  input: DreamInput,
  copy: Copy,
  context: Context
): Promise<string | null> {
  if (!(await isOpen(kernel.root, copy, context))) return null;
  const now = await siteOf(kernel, input, context);
  if ('problem' in now) return now.kind === 'not its own' ? now.problem : null;
  const { live, owner } = now.from;
  if (live === copy.live && (!copy.owner || owner === copy.owner)) return null;
  return `${input.root} is another folder now`;
}

async function landedAt(
  kernel: DreamKernel,
  input: DreamInput,
  copy: Copy,
  outcome: Outcome
): Promise<Settled> {
  const moved =
    outcome.state === 'done' ? await movedFrom(kernel, input, copy, BACKGROUND_CONTEXT) : null;
  if (!moved) return landed(kernel.root, copy, outcome);
  const note = `the dream's changes weren't written to ${copy.live}: ${moved}. ${AGAIN}`;
  return {
    ...(await landed(kernel.root, copy, { state: 'failed', note })),
    kept: true,
    problem: 'writing',
  };
}

export async function landCopy(
  kernel: DreamKernel | undefined,
  input: DreamInput | undefined,
  outcome: Outcome
): Promise<Settled> {
  const copy = input?.copy;
  if (!copy) return { outcome, kept: false };
  if (!kernel) return { outcome: unwritten(copy, outcome), kept: true };
  let known: Settled | undefined;
  let settled: Settled;
  try {
    known = await resultOf(kernel.root, copy, input.id, BACKGROUND_CONTEXT);
    settled = known ?? (await landedAt(kernel, input, copy, outcome));
  } catch (error) {
    settled = unlanded(copy, error as Error);
  }
  if (!known) await keepResult(kernel.root, copy, input.id, settled, BACKGROUND_CONTEXT);
  await removeCopy(kernel.root, copy, BACKGROUND_CONTEXT);
  await pruneSaved(kernel.root, BACKGROUND_CONTEXT);
  return settled;
}

function unwritten(copy: Copy, outcome: Outcome): Outcome {
  if (outcome.state !== 'done') return outcome;
  const note = `the dream's changes weren't written to ${copy.live}: this SLICC runs without kernel users`;
  return { state: 'failed', note };
}

const noted = (state: Outcome['state'], ...notes: (string | null)[]): Outcome => ({
  state,
  note: notes.filter(Boolean).join(' ') || null,
});

function unlanded(copy: Copy, error: Error): Settled {
  const note = `the dream's changes weren't written to ${copy.live}: ${error.message}. ${AGAIN}`;
  return error instanceof NotSaved
    ? { outcome: noted('skipped', note), kept: true, problem: 'saving' }
    : { outcome: noted('failed', note), kept: true, problem: 'writing' };
}

const failedIn = ({ stopped, lost, gone, emptied, unchecked }: Landed): boolean =>
  Boolean(stopped || lost.length || gone.length || emptied.length || unchecked);

async function landed(shell: Shell, copy: Copy, outcome: Outcome): Promise<Settled> {
  try {
    if (outcome.state !== 'done') {
      const left = await dropCopy(shell, copy, BACKGROUND_CONTEXT);
      return { outcome: noted(outcome.state, outcome.note, left), kept: left !== '' };
    }
    const result = await writeBack(shell, copy, BACKGROUND_CONTEXT);
    const note = landedNote(copy.live, result);
    if (failedIn(result)) return { outcome: noted('failed', note), kept: true, problem: 'writing' };
    const { left } = result;
    return {
      outcome: noted('done', outcome.note, note),
      kept: left.length > 0,
      ...(left.length ? { left } : {}),
    };
  } catch (error) {
    return unlanded(copy, error as Error);
  }
}
