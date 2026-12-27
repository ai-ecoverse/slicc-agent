import type { Why } from './plan.ts';
import { SAVED_DAYS, untidyText } from './saved.ts';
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
  ['unseen', () => "Links and hidden files aren't written"],
  ['waits', () => 'So no old text was removed, and these are as before'],
];

export const notBack = (live: string, why: string): string =>
  `Not every old file was back in ${live}: ${why}. SLICC tries to put them back every 5 minutes and when it starts, and starts no dream there before. The folder must be open and writable and have space.`;

export const untidy = (live: string, why: string, hidden: string, saved: string): string =>
  `${why}. SLICC still has to tidy up in ${live} after the last dream ${untidyText(hidden, saved)}`;

export function landedNote(live: string, result: Landed): string {
  const { left, lost, gone, emptied, unchecked, beside, pending, saved, stopped } = result;
  const notes: string[] = [];
  if (stopped)
    notes.push(
      `writing the dream's changes to ${live} stopped, so some may already be there: ${stopped}.`
    );
  for (const [why, text] of REASONS) {
    const paths = left.filter((one) => one.why === why).map(({ path }) => path);
    if (paths.length) notes.push(`${text(live)}: ${named(paths)}.`);
  }
  if (emptied.length)
    notes.push(`These notes in ${live} had text and are empty now: ${named(emptied)}.`);
  if (unchecked)
    notes.push(`SLICC couldn't check the dream's notes in ${live} afterwards: ${unchecked}.`);
  if (lost.length) notes.push(`Missing or changed in ${live} afterwards: ${named(lost)}.`);
  if (gone.length)
    notes.push(
      `Not there any more in ${live}, and SLICC has no copy, because they were new or changed during the dream: ${named(gone)}.`
    );
  if (beside.length) notes.push(`Put back beside newer files: ${named(beside)}.`);
  if (pending) notes.push(notBack(live, pending));
  const bad = stopped || lost.length || emptied.length || unchecked || left.length;
  if (saved && bad)
    notes.push(`The files as they were before are in ${saved} for ${SAVED_DAYS} days.`);
  if (bad || gone.length) notes.push(AGAIN);
  return notes.join(' ');
}
