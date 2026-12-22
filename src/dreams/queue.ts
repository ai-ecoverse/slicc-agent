import type { Context } from '@earendil-works/chord/context';
import { AgentDoc, type ConversationId, type ModelRef, type Tx } from '@earendil-works/pi-durable';
import type { ConeRecord } from '../agents.ts';
import type { Host } from '../memory/prompt.ts';
import { bundleOf, wikiRoot } from './kernel.ts';
import type { Job } from './prompts.ts';
import { bundleRoot, type DreamSettings } from './settings.ts';
import {
  type DreamAttach,
  DreamsDoc,
  type DreamsState,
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

type Roots = { roots: string[]; chosen: 'owner' | 'cone' };

async function bundlesOf(
  deps: QueueDeps,
  cone: string,
  listed: string[] | null,
  context: Context
): Promise<Roots> {
  if (listed) return { roots: listed, chosen: 'owner' };
  const env = await (await deps.attached()).kernel?.coneEnv(cone);
  const root = bundleRoot(await wikiRoot(env, context));
  return { roots: root ? [root] : [], chosen: 'cone' };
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
  off: string | null;
  model?: ModelRef;
  thinking?: string;
};

function wantedOf(plan: Plan, tail: number): Wanted[] {
  const { cone, record, by, chosen, roots, from, off, model, thinking } = plan;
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
          allow: chosen.allow,
        }))),
  ];
}

export function enqueuer(deps: QueueDeps) {
  return async (cone: string, by: Job['by'], context: Context): Promise<Queued> => {
    const host = await deps.ready;
    const record = host.agents.state().cones[cone];
    if (!record) return { cone, jobs: [], off: null };
    const chosen = await deps.settings(context);
    const { roots, chosen: from } = await bundlesOf(deps, cone, chosen.bundles, context);
    const off = roots.length ? offReason((await deps.attached()).kernel) : null;
    const conversation = record.conversation as ConversationId;
    const stored = await host.harness.snapshot(AgentDoc, conversation, context);
    const model = chosen.model ?? stored?.model;
    const thinking = chosen.model ? undefined : stored?.thinkingLevel;
    const plan: Plan = {
      cone,
      record,
      by,
      chosen,
      roots,
      from,
      off,
      ...(model ? { model } : {}),
      ...(thinking ? { thinking } : {}),
    };
    let tell = false;
    const jobs = await host.harness.commit(async (tx) => {
      const doc = await tx.doc(DreamsDoc);
      const tail = Number((await tx.latestEntryId(conversation)) ?? 0);
      const queued = await placed(doc, wantedOf(plan, tail));
      tell = off !== null && doc.told[cone] !== off;
      if (off) doc.told[cone] = off;
      await deps.next(tx, doc);
      return queued;
    }, context);
    if (tell && off)
      await (await deps.attached()).licks
        ?.deliver(offLick(cone, record.name, roots, off), context)
        .catch(() => undefined);
    return { cone, name: record.name, jobs, off };
  };
}
