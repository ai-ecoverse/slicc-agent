import type { Context } from '@earendil-works/chord/context';
import type { Harness } from '@earendil-works/pi-durable';
import type { InheritedTaint } from '../guests/guard.ts';
import { GuestsDoc, seatIn } from '../guests/seats.ts';
import { taggedTaints, UNKNOWN } from '../guests/tags.ts';
import { TAINT_TAG } from '../kernel/sightings.ts';
import { type Present, SLACK_MS, together, within } from './around.ts';
import { inGit, type Looked, type Part, type Placed, type Times } from './digest.ts';
import type { FileRecord, FileTrust, Held, Why } from './doc.ts';

type Verdict = { why: Why; taints: InheritedTaint[]; held?: Held } | null;

const stampOf = ({ sha, modified }: Part) => `${sha} ${modified}`;

export const lastSeen = (doc: Readonly<FileTrust>, kept: FileRecord | undefined): number =>
  kept?.mounted?.seen ?? kept?.at ?? (doc.since as number);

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
    { links, moved, loose, uids }: Placed,
    kept: FileRecord | undefined
  ): Present => {
    const at = changed ?? modified;
    const met = [at, modified, links, ...(kept ? [] : moved)].map((time) =>
      within(doc.spans, time, time, uids)
    );
    if (loose || (kept && at < kept.at))
      met.push(within(doc.spans, lastSeen(doc, kept), now(), uids));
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
    const held = placed.loose ? kept?.mounted?.held : undefined;
    if (author === undefined)
      return held?.parts[part.rel] === stampOf(part) ? held : byTime(doc, part, placed, kept);
    return author ?? within(doc.spans, placed.links, placed.links, placed.uids);
  };

  const byAbsence = (doc: Readonly<FileTrust>, looked: Looked, kept: FileRecord): Present => {
    const { parts, turned, links, loose, uids } = looked;
    if (loose) return within(doc.spans, lastSeen(doc, kept), now(), uids);
    const last = Math.max(turned, ...parts.map(({ changed }) => changed as number));
    return together([last, links].map((time) => within(doc.spans, time, time, uids)));
  };

  const judge = async (
    doc: Readonly<FileTrust>,
    looked: Looked,
    kept: FileRecord | undefined,
    using: Context
  ): Promise<Verdict> => {
    const { parts, loose } = looked;
    const found: Present[] = [];
    const marked: Record<string, string> = {};
    for (const part of parts) {
      const one = await byPart(doc, part, looked, kept, using);
      if (!one?.unknown && !one?.taints.length) continue;
      found.push(one);
      marked[part.rel] = stampOf(part);
    }
    const rels = new Set(parts.map(({ rel }) => rel));
    if (kept && Object.keys(kept.parts).some((rel) => !rels.has(rel) && !inGit(rel)))
      found.push(byAbsence(doc, looked, kept));
    const { taints, unknown } = together(found);
    if (!taints.length && !unknown) return null;
    return {
      ...(taints.length ? { why: 'guest', taints } : { why: 'unknown', taints: [UNKNOWN] }),
      ...(loose ? { held: { taints, unknown, parts: marked } } : {}),
    };
  };

  return { byPart, byTime, judge, namesOf };
}
