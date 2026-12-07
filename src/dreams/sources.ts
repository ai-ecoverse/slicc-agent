import type { Context } from '@earendil-works/chord/context';
import type {
  Conversation,
  Cursor,
  EntryId,
  EntryRecord,
  Harness,
} from '@earendil-works/pi-durable';
import { type Line, linesOf, TRANSCRIPT_CHARS, transcriptOf } from '../memory/extract.ts';
import { parseMemory, redactSecrets, serializeMemory } from '../memory/format.ts';
import {
  InputOriginDoc,
  type OriginState,
  originOf,
  ownerTexts,
  placedBy,
} from '../memory/origin.ts';
import { scrubTexts } from '../secrets/scrub.ts';

export async function originsMarked(
  text: string,
  scope: string,
  origins: Readonly<OriginState> | null | undefined
): Promise<string> {
  const doc = parseMemory(text);
  for (const section of doc.sections)
    for (const entry of section.entries) {
      const origin =
        (await originOf(scope, { ...entry, section: section.name }, origins)) ?? 'unknown';
      entry.body = entry.body ? `origin: ${origin}\n\n${entry.body}` : `origin: ${origin}`;
    }
  return serializeMemory(doc);
}

export async function turnsOf(
  harness: Pick<Harness, 'snapshot' | 'submission'>,
  conversation: Pick<Conversation, 'entries'>,
  from: number,
  tail: number,
  context: Context
): Promise<Line[]> {
  const fresh: EntryRecord[] = [];
  let cursor: Cursor | undefined;
  do {
    const page = await conversation.entries(
      { minEntryId: (from + 1) as EntryId, order: 'ascending' },
      100,
      cursor,
      context
    );
    fresh.push(...page.items);
    cursor = page.next;
  } while (cursor);
  const typed = await ownerTexts(
    fresh,
    await harness.snapshot(InputOriginDoc, context),
    placedBy(harness),
    context
  );
  return linesOf(fresh, tail, typed);
}

export async function cleaned(texts: readonly string[]): Promise<string[]> {
  return scrubTexts(texts.map((text) => redactSecrets(text).text));
}

export { TRANSCRIPT_CHARS, transcriptOf };
