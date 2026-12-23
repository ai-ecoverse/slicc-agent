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
  type Mount,
  makeCopy,
  mounted,
  removeCopy,
  resultAt,
} from './copy.ts';
import { PENDING, sweepHidden } from './hidden.ts';
import {
  type Bundle,
  bundleOf,
  CommandFailed,
  coneGrantScripts,
  coneProblem,
  type DreamKernel,
  grantScript,
  type Ran,
  reach,
  restoreScript,
  run,
  type Shell,
  SOURCES,
  TEMP,
  Unavailable,
} from './kernel.ts';
import { AGAIN, landedNote } from './note.ts';
import type { DreamInput, Job } from './prompts.ts';
import { NotSaved, pruneSaved } from './saved.ts';
import { cleaned, originsMarked, transcriptOf, turnsOf } from './sources.ts';
import type { Outcome } from './state.ts';
import { dropCopy, writeBack } from './write.ts';

type Wrote = { ok: true } | { ok: false; error: { message: string } };

export async function written(result: Promise<Wrote>): Promise<void> {
  const done = await result;
  if (!done.ok) throw new Error(done.error.message);
}

export type Staged = { input: DreamInput; owner: string } | { problem: string };

export type Staging = {
  job: Job;
  host: Host;
  place: Place;
  memory: string;
  from: number;
  lines: readonly Line[];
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

async function grant(
  kernel: DreamKernel,
  shell: Shell,
  target: { bundle: Bundle; root: string; job: Job },
  context: Context
): Promise<Ran> {
  const { bundle, root, job } = target;
  if (job.chosen === 'owner') return run(kernel.root, grantScript(bundle, root), context);
  const scripts = coneGrantScripts(bundle, root, job.cone);
  const grouped = await run(kernel.root, scripts.root, context);
  return grouped.code === 0 ? run(shell, scripts.cone, context) : grouped;
}

type Site = {
  bundle: Bundle;
  shell: Shell;
  reached: { root: string; owner: string; groups: string[] };
  from: From | undefined;
};

async function siteOf(
  kernel: DreamKernel,
  job: Pick<Job, 'cone' | 'name' | 'root' | 'chosen'>,
  context: Context
): Promise<Site | { problem: string }> {
  const bundle = await bundleOf(job.root as string);
  const owned = job.chosen === 'owner';
  const shell = owned ? kernel.root : await kernel.coneEnv(job.cone);
  if (!shell) return { problem: `cone ${job.name}'s environment can't be resolved` };
  if ((await mounted(kernel.root, bundle.root, context))?.empty)
    return { problem: `the folder of ${bundle.root} isn't open: insert it again in Files` };
  const at: { mount: Mount | null } = { mount: null };
  const reached = await reach(shell, bundle.root, context, async (canonical) => {
    at.mount = await mounted(kernel.root, canonical, context);
    return at.mount !== null;
  });
  const outside = at.mount;
  if ('problem' in reached) return reached;
  const theirs = owned ? null : coneProblem(reached.root, reached.owner, job.cone);
  if (theirs) return { problem: theirs };
  if (outside && !owned)
    return {
      problem: `${reached.root} is a mounted folder outside SLICC: only the owner can have dreams write there, by listing it in dream.bundles`,
    };
  const { root: live, owner, groups } = reached;
  const from =
    outside || groups.length ? { live, source: outside?.source ?? '', owner } : undefined;
  return { bundle, shell, reached, from };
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

async function undone(kernel: DreamKernel, job: Job, { bundle, reached, from }: Site) {
  const copy = from && copyOf(bundle, from);
  const real = copy?.dir ?? reached.root;
  const input = { ...job, bundle, real, ...(copy ? { copy } : {}) };
  await restoreBundle(kernel, input, reached.owner);
  if (copy) await dropCopy(kernel.root, copy, BACKGROUND_CONTEXT);
}

export async function stageBundle(
  kernel: DreamKernel,
  staging: Staging,
  context: Context
): Promise<Staged> {
  const { job } = staging;
  const site = await siteOf(kernel, job, context);
  if ('problem' in site) return site;
  const { bundle, shell, reached, from } = site;
  try {
    const env = await kernel.user(bundle, reached.groups, job.cone);
    if (from) {
      await dropCopy(kernel.root, copyOf(bundle, from), BACKGROUND_CONTEXT);
      await sweepHidden(kernel.root, BACKGROUND_CONTEXT);
    }
    const copy = from && (await makeCopy(kernel.root, bundle, from, context));
    if (!copy) {
      const granted = await grant(kernel, shell, { bundle, root: reached.root, job }, context);
      if (granted.code !== 0)
        throw new CommandFailed(`the dream's user couldn't be given ${reached.root}`, granted.err);
    }
    return await stageSources(staging, { bundle, env, reached, copy }, context);
  } catch (error) {
    await undone(kernel, job, site);
    throw error;
  }
}

type Target = {
  bundle: Bundle;
  env: Awaited<ReturnType<DreamKernel['user']>>;
  reached: { root: string; owner: string };
  copy: Copy | undefined;
};

async function stageSources(
  staging: Staging,
  { bundle, env, reached, copy }: Target,
  context: Context
): Promise<Staged> {
  const { job } = staging;
  const real = copy?.dir ?? reached.root;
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
    env.writeFile(`${config}/config.json`, `${JSON.stringify({ root: real })}\n`, context)
  );
  return {
    input: { ...job, from: staging.from, bundle, real, ...(copy ? { copy } : {}) },
    owner: reached.owner,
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

export type Settled = { outcome: Outcome; kept: boolean; problem?: string };

async function resultOf(
  shell: Shell,
  copy: Copy,
  id: string,
  context: Context
): Promise<Settled | undefined> {
  const read = await run(shell, `cat -- ${quote(resultAt(copy))} 2>/dev/null`, context);
  try {
    const known = JSON.parse(read.out) as { id: string; settled: Settled };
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

export async function landCopy(
  kernel: DreamKernel | undefined,
  input: DreamInput | undefined,
  outcome: Outcome
): Promise<Settled> {
  const copy = input?.copy;
  if (!copy) return { outcome, kept: false };
  if (!kernel) return { outcome: unwritten(copy, outcome), kept: true };
  const known = await resultOf(kernel.root, copy, input.id, BACKGROUND_CONTEXT);
  const settled = known ?? (await landed(kernel.root, copy, outcome));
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

async function landed(shell: Shell, copy: Copy, outcome: Outcome): Promise<Settled> {
  try {
    if (outcome.state !== 'done') {
      const left = await dropCopy(shell, copy, BACKGROUND_CONTEXT);
      return { outcome: noted(outcome.state, outcome.note, left), kept: left !== '' };
    }
    const result = await writeBack(shell, copy, BACKGROUND_CONTEXT);
    const note = landedNote(copy.live, result);
    if (result.stopped || result.lost.length || result.gone.length)
      return { outcome: noted('failed', note), kept: true, problem: note };
    return { outcome: noted('done', outcome.note, note), kept: result.left.length > 0 };
  } catch (error) {
    const note = `the dream's changes weren't written to ${copy.live}: ${(error as Error).message}. ${AGAIN}`;
    const state = error instanceof NotSaved ? 'skipped' : 'failed';
    return { outcome: noted(state, note), kept: true, problem: note };
  }
}
