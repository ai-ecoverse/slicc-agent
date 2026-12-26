import type { ModelRef } from '@earendil-works/pi-durable';
import { type Allow, allowOf } from './allow.ts';

export const DEFAULT_DREAM_IDLE_MINUTES = 480;
export const LARGE_DAYS = 7;

export type AllowChanges = { tools?: unknown; commands?: unknown };

export type DreamSettings = {
  idleMinutes: number;
  model: ModelRef | null;
  memory: boolean;
  bundles: string[] | null;
  allow: Allow;
};

export function bundleRoot(value: unknown): string | null {
  if (typeof value !== 'string' || !value.startsWith('/') || /[\0\n\r]/.test(value)) return null;
  const parts = value.split('/').filter((part) => part && part !== '.');
  if (!parts.length || parts.includes('..')) return null;
  return `/${parts.join('/')}`;
}

export function modelRef(value: unknown): ModelRef | null {
  const named = typeof value === 'string' ? value.split('/') : [];
  const modelId = named.slice(1).join('/');
  return named[0] && modelId ? { provider: named[0], modelId } : null;
}

function section(text: string | undefined): Record<string, unknown> {
  try {
    const dream = (JSON.parse(text ?? '{}') as { dream?: unknown } | null)?.dream;
    return dream && typeof dream === 'object' && !Array.isArray(dream)
      ? (dream as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

export function dreamSettings(text: string | undefined): DreamSettings {
  const dream = section(text);
  const idle = dream.idleMinutes;
  const bundles = Array.isArray(dream.bundles)
    ? [...new Set(dream.bundles.map(bundleRoot).filter((root) => root !== null))]
    : null;
  return {
    idleMinutes:
      typeof idle === 'number' && Number.isFinite(idle) && idle >= 0
        ? idle
        : DEFAULT_DREAM_IDLE_MINUTES,
    model: modelRef(dream.model),
    memory: dream.memory !== false,
    bundles,
    allow: allowOf(
      dream.allow && typeof dream.allow === 'object' ? (dream.allow as AllowChanges) : undefined
    ),
  };
}
