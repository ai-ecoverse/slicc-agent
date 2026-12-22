import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Agents } from '../agents.ts';
import { distinctTaints, type InheritedTaint } from '../guests/guard.ts';
import type { LickTarget } from '../licks/lick.ts';
import type { Licks } from '../licks/licks.ts';
import { hash } from '../licks/sources.ts';
import type { Mark } from './doc.ts';

export const TELL_MS = 1000;

const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;

export const plain = (text: string): string =>
  text.replace(
    HIDDEN,
    (char) => `⟨U+${(char.codePointAt(0) as number).toString(16).toUpperCase().padStart(4, '0')}⟩`
  );

const uncheckedText = (problem: string): string =>
  `SLICC can't check whether a guest's program changed it (${plain(problem)})`;

export function whyText(mark: Pick<Mark, 'why' | 'names' | 'mounted' | 'problem'>): string {
  if (mark.problem !== undefined) return uncheckedText(mark.problem);
  const changed = mark.mounted
    ? "it's in a mounted folder, which keeps no change times, so it may have been changed"
    : 'it was changed';
  if (mark.why === 'unknown') return `${changed} while a program SLICC can't identify was running`;
  const names = mark.names.length ? ` (${mark.names.map(plain).join(', ')})` : '';
  return `${changed} while a guest's program${names} was running`;
}

export const shownAt = (path: string): string => plain(path.replace(/^\/home\/[^/]+(?=\/|$)/, '~'));

type Told = {
  path: string;
  mark: Mark | null;
  cone: string;
  taints: InheritedTaint[];
  problem?: string;
};

type Unchecked = Told & { problem: string };

type Marked = { path: string; mark: Mark };

export function hintLick(paths: readonly string[], target: LickTarget) {
  return {
    channel: 'fswatch' as const,
    source: 'instructions',
    title: 'Files changed since the first guest seat',
    text: 'SLICC now keeps track of who changes the files it follows, and these changed before that',
    body: [
      ...paths.map((path) => `- ${shownAt(path)}`),
      'They changed since the first guest seat on this cone, and they are used as they are. Tell the user, so they can look at them.',
    ].join('\n'),
    target,
    coalesce: false,
    eventId: `before:${hash(paths.join('\n'))}`,
  };
}

export function uncheckedLick(told: readonly Unchecked[], target: LickTarget) {
  const lines = told.map(({ path, problem }) => `- ${shownAt(path)}: ${uncheckedText(problem)}.`);
  return {
    channel: 'fswatch' as const,
    source: 'instructions',
    title: `Not used: ${told.length === 1 ? shownAt((told[0] as Unchecked).path) : `${told.length} files`}`,
    text: "SLICC can't check some files, so it doesn't use them",
    body: [...lines, 'Tell the user. They are used again once SLICC can check them.'].join('\n'),
    target,
    severity: 'warn' as const,
    coalesce: false,
    eventId: `unchecked:${hash(lines.join('\n'))}`,
  };
}

export function changedLick(told: readonly Marked[], target: LickTarget) {
  const lines = told.map(({ path, mark }) => `- ${shownAt(path)}: ${whyText(mark)}.`);
  const one = told.length === 1;
  return {
    channel: 'fswatch' as const,
    source: 'instructions',
    title: one
      ? `Not used: ${shownAt((told[0] as Marked).path)}`
      : `${told.length} files aren't used`,
    text: `SLICC doesn't use ${one ? 'a changed file' : `${told.length} changed files`}`,
    body: [
      ...lines,
      "Tell the user. If the change is theirs, they save the file again while no guest's program is running, in a skill each changed file, and it's used again.",
    ].join('\n'),
    target,
    severity: 'warn' as const,
    coalesce: false,
    eventId: `changed:${hash(told.map(({ path, mark }) => `${path} ${mark.digest} ${mark.modified}`).join('\n'))}`,
  };
}

export function teller(licks: Pick<Licks, 'deliver'>, agents: Pick<Agents, 'state'>) {
  const tell = new Map<string, Told>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    timer = undefined;
    const all = [...tell.values()];
    tell.clear();
    for (const cone of new Set(all.map((told) => told.cone))) {
      const mine = all.filter((told) => told.cone === cone);
      const target: LickTarget = agents.state().cones[cone] ? `cone:${cone}` : 'cone';
      const taints = distinctTaints(mine.flatMap((told) => told.taints));
      const marked = mine.filter((told): told is Told & Marked => told.mark !== null);
      const unchecked = mine.filter((told): told is Unchecked => told.problem !== undefined);
      const before = mine
        .filter((told) => told.mark === null && told.problem === undefined)
        .map(({ path }) => path);
      for (const lick of [
        ...(marked.length ? [changedLick(marked, target)] : []),
        ...(before.length ? [hintLick(before, target)] : []),
        ...(unchecked.length ? [uncheckedLick(unchecked, target)] : []),
      ])
        void licks
          .deliver({ ...lick, taints, followUp: true }, BACKGROUND_CONTEXT)
          .catch(() => undefined);
    }
  };
  const later = (told: Told) => {
    tell.set(told.path, told);
    timer ??= setTimeout(flush, TELL_MS);
  };

  return { later, stop: () => clearTimeout(timer) };
}
