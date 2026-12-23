import type { Why } from './plan.ts';
import { SAVED_DAYS } from './saved.ts';
import type { Landed } from './write.ts';

export const NAMED = 10;
export const AGAIN = 'The next dream files these turns again.';

export function named(paths: readonly string[]): string {
  const more = paths.length > NAMED ? ` and ${paths.length - NAMED} more` : '';
  return `${paths.slice(0, NAMED).join(', ')}${more}`;
}

const REASONS: [Why, (live: string) => string][] = [
  ['changed', (live) => `Kept as changed in ${live} during the dream`],
  [
    'name',
    (live) =>
      `Not written, because ${live} can't hold a file of that name, or not beside one with almost the same name`,
  ],
  ['unsure', () => "SLICC couldn't look whether these are written"],
  ['way', () => 'Not written, because something else is in the way'],
  ['waits', () => 'So nothing was removed, and these are as before'],
];

export function landedNote(live: string, result: Landed): string {
  const { left, unseen, lost, gone, found, saved, stopped } = result;
  const notes: string[] = [];
  if (stopped)
    notes.push(
      `writing the dream's changes to ${live} stopped, so some may already be there: ${stopped}.`
    );
  for (const [why, text] of REASONS) {
    const paths = left.filter((one) => one.why === why).map(({ path }) => path);
    if (paths.length) notes.push(`${text(live)}: ${named(paths)}.`);
  }
  if (lost.length) notes.push(`Missing or changed in ${live} afterwards: ${named(lost)}.`);
  if (gone.length)
    notes.push(
      `Not there any more in ${live}, and SLICC has no copy, because they were new or changed during the dream: ${named(gone)}.`
    );
  if (found.length)
    notes.push(`Changed while they were removed, and kept in ${saved}/found: ${named(found)}.`);
  if (saved && (stopped || lost.length))
    notes.push(`The files as they were before are in ${saved} for ${SAVED_DAYS} days.`);
  if (unseen.length) notes.push(`Links and hidden files aren't written: ${named(unseen)}.`);
  if (stopped || lost.length || gone.length || left.length) notes.push(AGAIN);
  return notes.join(' ');
}
