import { TAINT_TAG } from '../kernel/sightings.ts';
import { sprinklesOf } from '../sprinkles/cgi.ts';

export const UNATTRIBUTED = 'unavailable';

const objectOf = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

export const stampOf = (request: unknown): Record<string, unknown> =>
  objectOf(objectOf(request).stamp);

export function attributed(request: unknown): boolean {
  const { users } = stampOf(request);
  return users === 'report' || users === 'enforce';
}

const text = (value: unknown): value is string => typeof value === 'string';

export function tagOf(tag: unknown): { kind?: unknown; agentId?: unknown; where?: unknown } | null {
  if (!text(tag)) return null;
  try {
    const parsed = JSON.parse(tag);
    return typeof parsed === 'object' && parsed !== null ? parsed : null;
  } catch {
    return null;
  }
}

export function stampTags(request: unknown): string[] {
  const { tag, tags } = stampOf(request);
  return [...new Set([tag, ...(Array.isArray(tags) ? tags : [])].filter(text))];
}

function known(tag: string): boolean {
  if (tag.startsWith(TAINT_TAG) || sprinklesOf([tag])[0]) return true;
  const by = tagOf(tag);
  return (by?.kind === 'agent' && text(by.agentId)) || (by?.kind === 'user' && text(by.where));
}

export const identified = (request: unknown): boolean =>
  stampOf(request).uid === 0 || stampTags(request).some(known);
