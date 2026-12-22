import { distinctTaints, type InheritedTaint } from '../guests/guard.ts';

export type Span = {
  from: number;
  to: number | null;
  taints: InheritedTaint[];
  unknown?: true;
};

export type Present = { taints: InheritedTaint[]; unknown: boolean };

export const SPANS_KEPT = 200;
export const SLACK_MS = 1000;

export function within(spans: readonly Span[], from: number, to: number): Present {
  const met = spans.filter(
    (span) => span.from <= to + SLACK_MS && (span.to ?? Infinity) >= from - SLACK_MS
  );
  return {
    taints: distinctTaints(met.flatMap((span) => span.taints)),
    unknown: met.some((span) => span.unknown),
  };
}

export function advanced(
  spans: readonly Span[],
  present: Present & { from: number },
  at: number
): Span[] {
  const { taints, unknown, from } = present;
  const open = unknown ? spans.find((span) => span.unknown && span.to === null) : undefined;
  const next: Span[] = spans
    .filter((span) => span !== open)
    .map((span) => ({ ...span, to: span.to ?? at }));
  if (taints.length) next.push({ from, to: null, taints: distinctTaints(taints) });
  if (unknown) next.push(open ?? { from, to: null, taints: [], unknown });
  while (next.length > SPANS_KEPT) {
    const [first, second] = next.splice(0, 2) as [Span, Span];
    next.unshift({
      from: Math.min(first.from, second.from),
      to: Math.max(first.to as number, second.to as number),
      taints: distinctTaints([...first.taints, ...second.taints]),
      ...(first.unknown || second.unknown ? { unknown: true } : {}),
    });
  }
  return next;
}
