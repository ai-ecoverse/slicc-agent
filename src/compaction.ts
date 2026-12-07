import { type CompactOnIdle, compactOnIdle } from '@ai-ecoverse/pi-durable-extras/compact-on-idle';
import type { Context } from '@earendil-works/chord/context';
import { type Host, whoIs } from './memory/prompt.ts';

export const COMPACT_IDLE = 'slicc.compact-idle';
export const DEFAULT_COMPACT_IDLE_MINUTES = 65;
export const DEFAULT_COMPACT_MIN_TOKENS = 100_000;

export type CompactionSettings = { idleMinutes: number; minTokens: number };

const counted = (value: unknown, fallback: number) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;

export function compactionSettings(text: string | undefined): CompactionSettings {
  let compaction: { idleMinutes?: unknown; minTokens?: unknown } = {};
  try {
    const parsed = JSON.parse(text ?? '{}') as { compaction?: typeof compaction };
    compaction =
      parsed.compaction && typeof parsed.compaction === 'object' ? parsed.compaction : {};
  } catch {
    compaction = {};
  }
  return {
    idleMinutes: counted(compaction.idleMinutes, DEFAULT_COMPACT_IDLE_MINUTES),
    minTokens: counted(compaction.minTokens, DEFAULT_COMPACT_MIN_TOKENS),
  };
}

export function coneCompaction(
  ready: Promise<Pick<Host, 'agents'>>,
  text: (context: Context) => Promise<string | undefined>
): CompactOnIdle {
  const settings = async (context: Context) => compactionSettings(await text(context));
  return compactOnIdle({
    name: COMPACT_IDLE,
    enabled: async (_conversation, context) => (await settings(context)).idleMinutes > 0,
    async idleMs(conversation, context) {
      const host = await ready;
      if (whoIs(host.agents.state(), conversation).kind !== 'cone') return undefined;
      const { idleMinutes } = await settings(context);
      return (idleMinutes > 0 ? idleMinutes : DEFAULT_COMPACT_IDLE_MINUTES) * 60_000;
    },
    minTokens: async (_conversation, context) => (await settings(context)).minTokens,
  });
}
