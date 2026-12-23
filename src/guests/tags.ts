import type { Context } from '@earendil-works/chord/context';
import { type ConversationId, defineDoc, type Harness, LiveDoc } from '@earendil-works/pi-durable';
import { boundedDeltas } from '../checkpoints.ts';
import { CLEAN_TAG, TAINT_TAG } from '../kernel/sightings.ts';
import {
  canonical,
  distinctTaints,
  GATE_REASONS,
  type InheritedTaint,
  runTaints,
} from './guard.ts';

export const TaintTagDoc = defineDoc<{ tags: Record<string, InheritedTaint[]> }>({
  kind: 'slicc.taint-tags',
  checkpointWhen: boundedDeltas,
  version: 1,
  scope: 'session',
  initial: () => ({ tags: {} }),
});

export const UNKNOWN: InheritedTaint = { seat: null, tier: '' };

const recorded = (entry: unknown): entry is InheritedTaint[] =>
  Array.isArray(entry) &&
  entry.length > 0 &&
  entry.every(
    (taint) =>
      typeof taint === 'object' &&
      taint !== null &&
      (taint.seat === null || typeof taint.seat === 'string') &&
      typeof taint.tier === 'string'
  );

const keyOf = (taints: readonly InheritedTaint[]) =>
  canonical(
    distinctTaints(taints)
      .map((taint) => [taint.seat, taint.tier])
      .sort()
  );

export function taintTag(
  harness: Pick<Harness, 'commit'>,
  taints: readonly InheritedTaint[],
  context: Context
): Promise<string> {
  const key = keyOf(taints);
  return harness.commit(async (tx) => {
    const doc = await tx.doc(TaintTagDoc);
    const found = Object.entries(doc.tags).find(
      ([, kept]) => recorded(kept) && keyOf(kept) === key
    )?.[0];
    if (found) return `${TAINT_TAG}${found}`;
    const id = crypto.randomUUID();
    doc.tags[id] = distinctTaints(taints);
    return `${TAINT_TAG}${id}`;
  }, context);
}

export async function taggedTaints(
  harness: Pick<Harness, 'snapshot'>,
  tags: readonly string[],
  context: Context
): Promise<InheritedTaint[]> {
  const ours = tags.filter((tag) => tag.startsWith(TAINT_TAG));
  if (!ours.length) return [];
  const kept = (await harness.snapshot(TaintTagDoc, context))?.tags ?? {};
  return distinctTaints(
    ours.flatMap((tag) => {
      const id = tag.slice(TAINT_TAG.length);
      const entry: unknown = Object.hasOwn(kept, id) ? kept[id] : undefined;
      return recorded(entry) ? entry : [UNKNOWN];
    })
  );
}

export const cleanTag = (): string => `${CLEAN_TAG}${crypto.randomUUID()}`;

export type TagOf = (conversationId: number, context: Context) => Promise<string | undefined>;

export const ownersTag =
  (tagOf: TagOf): TagOf =>
  async (conversationId, context) => {
    const tag = await tagOf(conversationId, context);
    if (tag?.startsWith(TAINT_TAG)) throw new Error(GATE_REASONS.unknown);
    return tag;
  };

export function runTag(
  harness: () => Pick<Harness, 'commit' | 'submission' | 'snapshot'> | undefined
): TagOf {
  return async (conversationId, context) => {
    const held = harness();
    if (!held) return undefined;
    const taints = await runTaints(held, conversationId as ConversationId, context);
    if (taints.length) return taintTag(held, taints, context);
    const live = await held.snapshot(LiveDoc, conversationId as ConversationId, context);
    return live?.run ? cleanTag() : undefined;
  };
}
