import type { Context } from '@earendil-works/chord/context';
import type { Harness } from '@earendil-works/pi-durable';
import type { InheritedTaint } from '../guests/guard.ts';
import { GuestsDoc, seatIn } from '../guests/seats.ts';
import { taggedTaints, UNKNOWN } from '../guests/tags.ts';
import { TAINT_TAG } from '../kernel/sightings.ts';
import { type Present, SLACK_MS, together, within } from './around.ts';
import { inGit, type Looked, type Part, type Placed, type Times } from './digest.ts';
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
    if ((part.changed ?? part.modified) > known.at + SLACK_MS) return undefined;
    if (!known.tag) return { unknown: true, taints: [] };
    return { unknown: false, taints: await taggedTaints(harness, [known.tag], using) };
  };

  const byTime = (
    doc: Readonly<FileTrust>,
    { changed, modified }: Times,
    { links, moved, uids }: Placed,
    kept: FileRecord | undefined
  ): Present => {
    const since = kept?.at ?? (doc.since as number);
    const met = [changed ?? modified, modified, links, ...(kept ? [] : moved)].map((at) =>
      within(doc.spans, at, at, uids)
    );
    if (changed === undefined || (kept && changed < since))
      met.push(within(doc.spans, since, now(), uids));
    return together(met);
  };

  const byPart = async (
    doc: Readonly<FileTrust>,
    part: Part,
    placed: Placed,
    kept: FileRecord | undefined,
    using: Context
  ): Promise<Present | null> => {
    if (kept?.parts[part.rel] === part.sha) return null;
    const author = await byAuthor(doc, part, using);
    if (author === undefined) return byTime(doc, part, placed, kept);
    return author ?? within(doc.spans, placed.links, placed.links, placed.uids);
  };

  const judge = async (
    doc: Readonly<FileTrust>,
    { parts, ...placed }: Looked,
    kept: FileRecord | undefined,
    using: Context
  ): Promise<Verdict> => {
    const found: Present[] = [];
    for (const part of parts) {
      const one = await byPart(doc, part, placed, kept, using);
      if (one) found.push(one);
    }
    const rels = new Set(parts.map(({ rel }) => rel));
    if (kept && Object.keys(kept.parts).some((rel) => !rels.has(rel) && !inGit(rel)))
      found.push(within(doc.spans, kept.at, now(), placed.uids));
    const { taints, unknown } = together(found);
    if (taints.length) return { why: 'guest', taints };
    return unknown ? { why: 'unknown', taints: [UNKNOWN] } : null;
  };

  return { byPart, byTime, judge, namesOf };
}
