import { canonical, distinctTaints, type InheritedTaint } from '../guests/guard.ts';

export type Present = { taints: InheritedTaint[]; unknown: boolean };

export type Here = Present & { uid: number | null };

export type Span = Here & { from: number; to: number | null };

export const SPANS_KEPT = 200;
export const SLACK_MS = 1000;

export type Uids = readonly number[] | null;

const reaches = (span: Span, uids: Uids): boolean =>
  span.uid === null || span.uid === 0 || uids === null || uids.includes(span.uid);

export function together(found: readonly Present[]): Present {
  return {
    taints: distinctTaints(found.flatMap((one) => one.taints)),
    unknown: found.some((one) => one.unknown),
  };
}

export function within(spans: readonly Span[], from: number, to: number, uids: Uids): Present {
  return together(
    spans.filter(
      (span) =>
        span.from <= to + SLACK_MS &&
        (span.to ?? Infinity) >= from - SLACK_MS &&
        reaches(span, uids)
    )
  );
}

export const endedBetween = (spans: readonly Span[], from: number, to: number): boolean =>
  spans.some((span) => span.to !== null && span.to >= from - SLACK_MS && span.to < to - SLACK_MS);

export const quietSince = (spans: readonly Span[], from: number): boolean =>
  spans.every((span) => span.to !== null && span.to < from - SLACK_MS);

const keyOf = ({ uid, taints, unknown }: Here) => canonical([uid, taints, unknown]);

export function advanced(
  spans: readonly Span[],
  here: readonly Here[],
  from: number,
  at: number
): Span[] {
  const fresh = new Map(here.map((one) => [keyOf(one), one]));
  const next = spans.map((span) =>
    span.to !== null || fresh.delete(keyOf(span)) ? span : { ...span, to: at }
  );
  for (const one of fresh.values()) next.push({ ...one, from, to: null });
  while (next.length > SPANS_KEPT) {
    const [first, second] = next.splice(0, 2) as [Span, Span];
    next.unshift({
      ...together([first, second]),
      uid: first.uid === second.uid ? first.uid : null,
      from: Math.min(first.from, second.from),
      to: first.to === null || second.to === null ? null : Math.max(first.to, second.to),
    });
  }
  return next;
}
