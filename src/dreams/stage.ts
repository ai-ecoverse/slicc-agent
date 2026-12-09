import type { Context } from '@earendil-works/chord/context';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ConversationId } from '@earendil-works/pi-durable';
import { quote } from '../kernel/env.ts';
import type { Line } from '../memory/extract.ts';
import { MemoryOriginDoc } from '../memory/origin.ts';
import type { Host } from '../memory/prompt.ts';
import type { Place } from '../memory/store.ts';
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
  const reached = await reach(shell, bundle.root, context);
  if ('problem' in reached) return reached;
  const theirs = owned ? null : coneProblem(reached.root, reached.owner, job.cone);
  if (theirs) return { problem: theirs };
  const env = await kernel.user(bundle, reached.groups);
  const granted = await grant(kernel, shell, { bundle, root: reached.root, job }, context);
  if (granted.code !== 0)
    return { problem: `the dream's user couldn't be given ${reached.root}: ${granted.err.trim()}` };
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
    env.writeFile(`${config}/config.json`, `${JSON.stringify({ root: reached.root })}\n`, context)
  );
  const reads = await coneReads(kernel, job, owned ? undefined : shell, reached.root, context);
  return {
    input: { ...job, from: staging.from, bundle, real: reached.root, reads },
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
