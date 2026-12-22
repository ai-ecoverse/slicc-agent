import { CLEAN_TAG, TAINT_TAG } from '../kernel/sightings.ts';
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

const has = (request: unknown, prefix: string): boolean =>
  stampTags(request).some((tag) => tag.startsWith(prefix));

export const guestTagged = (request: unknown): boolean => has(request, TAINT_TAG);

export interface Seen {
  started?: { tag?: string };
  top?: number;
}

const rooted = (request: unknown, seen: Seen | undefined): boolean =>
  (seen?.top ?? stampOf(request).uid) === 0;

const clean = (request: unknown, seen: Seen | undefined): boolean =>
  has(request, CLEAN_TAG) && (!seen?.started || seen.started.tag?.startsWith(CLEAN_TAG) === true);

export function started(request: unknown, seen?: Seen): boolean {
  const starter = starterOf(request);
  if (starter && starter.kind !== 'agent') return true;
  return rooted(request, seen) || clean(request, seen);
}

export const recordedTags = (seen: Seen | undefined): string[] => {
  const tag = seen?.started?.tag;
  return tag?.startsWith(TAINT_TAG) ? [tag] : [];
};

export const identified = (request: unknown, seen?: Seen): boolean =>
  started(request, seen) || guestTagged(request) || recordedTags(seen).length > 0;
