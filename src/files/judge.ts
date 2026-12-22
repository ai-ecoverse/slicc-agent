import type { Context } from '@earendil-works/chord/context';
import type { Harness } from '@earendil-works/pi-durable';
import { distinctTaints, type InheritedTaint } from '../guests/guard.ts';
import { GuestsDoc, seatIn } from '../guests/seats.ts';
import { taggedTaints } from '../guests/tags.ts';
import { TAINT_TAG } from '../kernel/sightings.ts';
import { type Present, SLACK_MS, within } from './around.ts';
import type { Looked, Part } from './digest.ts';
import type { FileRecord, FileTrust, Why } from './doc.ts';

type Verdict = { why: Why; taints: InheritedTaint[] } | null;

export function judging(harness: Pick<Harness, 'snapshot'>, now: () => number) {
  const namesOf = async (taints: readonly InheritedTaint[], using: Context) => {
    const seats = (await harness.snapshot(GuestsDoc, using))?.seats;
    const labels = taints.flatMap(({ seat }) => (seat && seatIn(seats, seat)?.label) || []);
    return [...new Set(labels)];
  };

  const byAuthor = async (
    doc: Readonly<FileTrust>,
    part: Part,
    using: Context
  ): Promise<Present | null | undefined> => {
    const known = doc.wrote[part.path];
    if (known?.sha !== part.sha) return undefined;
    if (known.tag && !known.tag.startsWith(TAINT_TAG)) return null;
    if (part.changed > known.at + SLACK_MS) return undefined;
    if (!known.tag) return { unknown: true, taints: [] };
    return { unknown: false, taints: await taggedTaints(harness, [known.tag], using) };
  };

  const byTime = (doc: Readonly<FileTrust>, changed: number, since: number | undefined) =>
    since !== undefined && changed < since
      ? within(doc.spans, since, now())
      : within(doc.spans, changed, changed);

  const byPart = async (
    doc: Readonly<FileTrust>,
    part: Part,
    changed: number,
    kept: FileRecord | undefined,
    using: Context
  ): Promise<Present | null> => {
    if (kept?.parts[part.rel] === part.sha) return null;
    const author = await byAuthor(doc, part, using);
    return author === undefined ? byTime(doc, changed, kept?.at) : author;
  };

  const judge = async (
    doc: Readonly<FileTrust>,
    { parts, links }: Looked,
    kept: FileRecord | undefined,
    using: Context
  ): Promise<Verdict> => {
    const found: Present[] = [];
    for (const part of parts) {
      const one = await byPart(doc, part, Math.max(part.changed, links), kept, using);
      if (one) found.push(one);
    }
    const rels = new Set(parts.map(({ rel }) => rel));
    if (kept && Object.keys(kept.parts).some((rel) => !rels.has(rel)))
      found.push(within(doc.spans, kept.at, now()));
    const taints = distinctTaints(found.flatMap((one) => one.taints));
    if (taints.length) return { why: 'guest', taints };
    return found.some((one) => one.unknown) ? { why: 'unknown', taints } : null;
  };

  return { byPart, judge, namesOf };
}
