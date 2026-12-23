import type { Context } from '@earendil-works/chord/context';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ConversationId } from '@earendil-works/pi-durable';
import type { Line } from '../memory/extract.ts';
import { MemoryOriginDoc } from '../memory/origin.ts';
import type { Host } from '../memory/prompt.ts';
import type { Place } from '../memory/store.ts';
import {
  type Copy,
  copyOf,
  dropCopy,
  type From,
  keptNote,
  type Mount,
  makeCopy,
  mounted,
  writeBack,
} from './copy.ts';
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
import type { DreamInput, Job } from './prompts.ts';
import { cleaned, originsMarked, transcriptOf, turnsOf } from './sources.ts';
import type { Outcome } from './state.ts';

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

export async function landCopy(
  kernel: DreamKernel | undefined,
  input: DreamInput | undefined,
  outcome: Outcome
): Promise<{ outcome: Outcome; kept: boolean }> {
  const copy = input?.copy;
  if (!copy) return { outcome, kept: false };
  if (!kernel) return { outcome: unwritten(copy, outcome), kept: true };
  const landed = await writtenBack(kernel, copy, outcome);
  const settled = await dropCopy(kernel.root, copy, BACKGROUND_CONTEXT);
  if (!settled) return landed;
  const note = [landed.outcome.note, settled].filter(Boolean).join(' ');
  return { outcome: { ...landed.outcome, note }, kept: true };
}

function unwritten(copy: Copy, outcome: Outcome): Outcome {
  if (outcome.state !== 'done') return outcome;
  const note = `the dream's changes weren't written to ${copy.live}: this SLICC runs without kernel users`;
  return { state: 'failed', note };
}

async function writtenBack(kernel: DreamKernel, copy: Copy, outcome: Outcome) {
  if (outcome.state !== 'done') return { outcome, kept: false };
  try {
    const note = keptNote(copy.live, await writeBack(kernel.root, copy, BACKGROUND_CONTEXT));
    if (!note) return { outcome, kept: false };
    return {
      outcome: { ...outcome, note: [outcome.note, note].filter(Boolean).join(' ') },
      kept: true,
    };
  } catch (error) {
    return { outcome: { state: 'failed' as const, note: (error as Error).message }, kept: true };
  }
}
