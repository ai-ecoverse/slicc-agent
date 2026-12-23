import type { Context } from '@earendil-works/chord/context';
import { AgentDoc, type ConversationId, type ModelRef, type Tx } from '@earendil-works/pi-durable';
import type { ConeRecord } from '../agents.ts';
import { distinctTaints, type InheritedTaint } from '../guests/guard.ts';
import type { Host } from '../memory/prompt.ts';
import { bundleOf, type DreamKernel, wikiFiles, wikiRoot } from './kernel.ts';
import type { Job } from './prompts.ts';
import { bundleRoot, type DreamSettings } from './settings.ts';
import { unavailable } from './stage.ts';
import {
  type DreamAttach,
  DreamsDoc,
  type DreamsState,
  marked,
  marksAt,
  offLick,
  offReason,
  type Queued,
  targetOf,
} from './state.ts';

export type QueueDeps = {
  ready: Promise<Host>;
  attached(): Promise<DreamAttach>;
  settings(context: Context): Promise<DreamSettings>;
  next(tx: Tx, doc: DreamsState): Promise<void>;
};

type Wanted = Omit<Job, 'id'>;

type Roots = { roots: string[]; chosen: 'owner' | 'cone'; marks: InheritedTaint[] };

async function bundlesOf(
  deps: QueueDeps,
  cone: string,
  listed: string[] | null,
  context: Context
): Promise<Roots> {
  if (listed) return { roots: listed, chosen: 'owner', marks: [] };
  const attached = await deps.attached();
  const env = await attached.kernel?.coneEnv(cone);
  const root = bundleRoot(await wikiRoot(env, context));
  if (!root) return { roots: [], chosen: 'cone', marks: [] };
  const marks = await marksAt(attached, await wikiFiles(env, context), context);
  return { roots: [root], chosen: 'cone', marks };
}

async function placed(doc: DreamsState, wanted: readonly Wanted[]): Promise<Job[]> {
  const jobs: Job[] = [];
  for (const want of wanted) {
    const at = doc.queue.findIndex((job) => targetOf(job) === targetOf(want));
    const known = doc.queue[at];
    const key = want.kind === 'kb' ? `:${(await bundleOf(want.root as string)).key}` : '';
    const job: Job = { ...want, id: known?.id ?? `${want.kind}:${want.cone}${key}:${doc.seq++}` };
    if (known) doc.queue[at] = job;
    else doc.queue.push(job);
    delete doc.last[targetOf(job)]?.again;
    jobs.push(job);
  }
  return jobs;
}

type Plan = {
  cone: string;
  record: ConeRecord;
  by: Job['by'];
  chosen: DreamSettings;
  roots: string[];
  from: Roots['chosen'];
  marks: InheritedTaint[];
  off: string | null;
  model?: ModelRef;
  thinking?: string;
};

function wantedOf(plan: Plan, tail: number): Wanted[] {
  const { cone, record, by, chosen, roots, from, marks, off, model, thinking } = plan;
  const base = {
    cone,
    name: record.name,
    by,
    at: Date.now(),
    conversation: record.conversation,
    tail,
    idleMinutes: chosen.idleMinutes,
    ...(model ? { model } : {}),
    ...(thinking ? { thinkingLevel: thinking } : {}),
  };
  return [
    ...(chosen.memory ? [{ ...base, kind: 'memory' as const }] : []),
    ...(off
      ? []
      : roots.map((root) => ({
          ...base,
          kind: 'kb' as const,
          root,
          chosen: from,
          ...(marks.length ? { marks } : {}),
          allow: chosen.allow,
        }))),
  ];
}

async function cutOf(plan: Plan, kernel: DreamKernel, context: Context): Promise<string | null> {
  const { cone, record, roots, from: chosen } = plan;
  for (const root of roots) {
    const cut = await unavailable(kernel, { cone, name: record.name, root, chosen }, context);
    if (cut) return cut;
  }
  return null;
}

const againOf = (doc: DreamsState, wanted: readonly Wanted[]): Wanted[] =>
  wanted.flatMap((want) => {
    const by = doc.last[targetOf(want)]?.again;
    return by ? [{ ...want, by }] : [];
  });

export function enqueuer(deps: QueueDeps) {
  return async (cone: string, by: Job['by'] | 'again', context: Context): Promise<Queued> => {
    const host = await deps.ready;
    const record = host.agents.state().cones[cone];
    if (!record) return { cone, jobs: [], off: null };
    const chosen = await deps.settings(context);
    const { roots, chosen: from, marks } = await bundlesOf(deps, cone, chosen.bundles, context);
    const { kernel } = await deps.attached();
    const off = roots.length ? offReason(kernel) : null;
    const conversation = record.conversation as ConversationId;
    const stored = await host.harness.snapshot(AgentDoc, conversation, context);
    const model = chosen.model ?? stored?.model;
    const thinking = chosen.model ? undefined : stored?.thinkingLevel;
    const plan: Plan = {
      cone,
      record,
      by: by === 'hand' ? by : 'idle',
      chosen,
      roots,
      from,
      marks,
      off,
      ...(model ? { model } : {}),
      ...(thinking ? { thinking } : {}),
    };
    const cut = by === 'hand' && kernel && !off ? await cutOf(plan, kernel, context) : null;
    let tell = false;
    const jobs = await host.harness.commit(async (tx) => {
      const doc = await tx.doc(DreamsDoc);
      const tail = Number((await tx.latestEntryId(conversation)) ?? 0);
      const wanted = wantedOf(plan, tail);
      const queued = await placed(doc, by === 'again' ? againOf(doc, wanted) : wanted);
      tell = off !== null && doc.told[cone] !== off;
      if (off) doc.told[cone] = off;
      await deps.next(tx, doc);
      return queued;
    }, context);
    if (tell && off) {
      const attached = await deps.attached();
      const all = distinctTaints([...marks, ...(await marksAt(attached, roots, context))]);
      const lick = marked(offLick(cone, record.name, roots, off), all);
      await attached.licks?.deliver(lick, context).catch(() => undefined);
    }
    return { cone, name: record.name, jobs, off, cut };
  };
}
