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

export type Starter =
  | { kind: 'agent'; agentId: string }
  | { kind: 'user'; where: string }
  | { kind: 'sprinkle'; id: string };

function named(tag: string): Starter | undefined {
  const by = tagOf(tag);
  if (by?.kind === 'agent' && text(by.agentId)) return { kind: 'agent', agentId: by.agentId };
  if (by?.kind === 'user' && text(by.where)) return { kind: 'user', where: by.where };
  return undefined;
}

export function starterOf(request: unknown): Starter | undefined {
  const tags = stampTags(request);
  const [id] = sprinklesOf(tags);
  if (id) return { kind: 'sprinkle', id };
  return tags.map(named).find((starter) => starter !== undefined);
}

export const asRoot = (request: unknown): boolean => stampOf(request).uid === 0;

export const started = (request: unknown): boolean =>
  asRoot(request) || starterOf(request) !== undefined;

export const guestTagged = (request: unknown): boolean =>
  stampTags(request).some((tag) => tag.startsWith(TAINT_TAG));

export const identified = (request: unknown): boolean => started(request) || guestTagged(request);
