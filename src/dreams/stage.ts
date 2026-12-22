import type { Context } from '@earendil-works/chord/context';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ConversationId } from '@earendil-works/pi-durable';
import { quote } from '../kernel/env.ts';
import type { Line } from '../memory/extract.ts';
import { MemoryOriginDoc } from '../memory/origin.ts';
import type { Host } from '../memory/prompt.ts';
import type { Place } from '../memory/store.ts';
import { type Copy, dropCopy, keptNote, makeCopy, mounted, writeBack } from './copy.ts';
import {
  type Bundle,
  bundleOf,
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

export async function stageBundle(
  kernel: DreamKernel,
  staging: Staging,
  context: Context
): Promise<Staged> {
  const { job } = staging;
  const bundle = await bundleOf(job.root as string);
  const owned = job.chosen === 'owner';
  const shell = owned ? kernel.root : await kernel.coneEnv(job.cone);
  if (!shell) return { problem: `cone ${job.name}'s environment can't be resolved` };
  if ((await mounted(kernel.root, bundle.root, context))?.empty)
    return { problem: `the folder of ${bundle.root} isn't open: insert it again in Files` };
  const reached = await reach(shell, bundle.root, context);
  if ('problem' in reached) return reached;
  const theirs = owned ? null : coneProblem(reached.root, reached.owner, job.cone);
  if (theirs) return { problem: theirs };
  const outside = await mounted(kernel.root, reached.root, context);
  if (outside && !owned)
    return {
      problem: `${reached.root} is a mounted folder outside SLICC: only the owner can have dreams write there, by listing it in dream.bundles`,
    };
  const env = await kernel.user(bundle, outside ? [] : reached.groups);
  let copy: Copy | undefined;
  if (outside) copy = await makeCopy(kernel.root, bundle, reached.root, context);
  else {
    const granted = await grant(kernel, shell, { bundle, root: reached.root, job }, context);
    if (granted.code !== 0)
      return {
        problem: `the dream's user couldn't be given ${reached.root}: ${granted.err.trim()}`,
      };
  }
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
  const reads = await coneReads(kernel, job, owned ? undefined : shell, real, context);
  return {
    input: { ...job, from: staging.from, bundle, real, reads, ...(copy ? { copy } : {}) },
    owner: reached.owner,
  };
}

async function coneReads(
  kernel: DreamKernel,
  job: Job,
  shell: Shell | undefined,
  root: string,
  context: Context
): Promise<boolean> {
  const cone = shell ?? (await kernel.coneEnv(job.cone));
  if (!cone) return false;
  const tested = await run(cone, `test -r ${quote(root)} && test -x ${quote(root)}`, context);
  return tested.code === 0;
}

export async function restoreBundle(
  kernel: DreamKernel | undefined,
  input: DreamInput | undefined,
  owner: string | undefined
): Promise<void> {
  if (!kernel || !input?.bundle || !input.real || !owner) return;
  await run(kernel.root, restoreScript(input.bundle, input.real, owner), BACKGROUND_CONTEXT).catch(
    () => undefined
  );
  await kernel.drop(input.bundle).catch(() => undefined);
}

export async function landCopy(
  kernel: DreamKernel | undefined,
  input: DreamInput | undefined,
  outcome: Outcome
): Promise<{ outcome: Outcome; kept: boolean }> {
  const copy = input?.copy;
  if (!kernel || !copy) return { outcome, kept: false };
  const landed = await writtenBack(kernel, copy, outcome);
  await dropCopy(kernel.root, copy, BACKGROUND_CONTEXT);
  return landed;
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
