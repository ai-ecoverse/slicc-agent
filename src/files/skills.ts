import type { Context } from '@earendil-works/chord/context';
import { quietSince, type Span } from './around.ts';
import { type Looked, MAIN } from './digest.ts';
import type { Mark } from './doc.ts';

export type Listed = { filePath: string; sha: string };

export type SkillUse = 'used' | 'stale' | 'left';

export interface SkillTrust {
  uses(skill: Listed, last: boolean, context: Context): Promise<SkillUse>;
  used<T extends Listed>(listed: readonly T[], last: boolean, context: Context): Promise<T[]>;
  changed(path: string, context: Context): Promise<Mark | null>;
  back(path: string, context: Context): Promise<boolean>;
}

export interface SkillTrustOptions {
  look: { file(path: string): Promise<Looked>; folder(dir: string): Promise<Looked> };
  decide(
    path: string,
    looked: Looked,
    text: string | undefined,
    context: Context
  ): Promise<Mark | null>;
  spans(context: Context): Promise<readonly Span[]>;
  unsure(path: string, problem: string): void;
  now(): number;
}

export const guarded = (path: string): boolean => /^\/(?:home|scoops)\//.test(path);

export const placeOf = (path: string): string =>
  path.endsWith(`/${MAIN}`) ? path.slice(0, path.lastIndexOf('/')) : path;

type Checked = { sha?: string | undefined; mark: Mark | null; problem?: string };

export function skillTrust(options: SkillTrustOptions): SkillTrust {
  const { look, decide, spans, unsure, now } = options;
  const usedAt = new Map<string, number>();
  const check = async (path: string, context: Context): Promise<Checked> => {
    const place = placeOf(path);
    const whole = place !== path;
    const looked = await (whole ? look.folder(place) : look.file(place));
    const main = looked.parts.find(({ rel }) => rel === (whole ? MAIN : ''));
    return { sha: main?.sha, mark: await decide(place, looked, undefined, context) };
  };
  const quiet = (path: string, met: readonly Span[]) => quietSince(met, usedAt.get(path) ?? 0);
  const uses = async ({ filePath, sha }: Listed, last: boolean, context: Context) => {
    if (!guarded(filePath)) return 'used';
    const at = now();
    const found = await check(filePath, context).catch((error): Checked => {
      context.abortSignal?.throwIfAborted();
      return { mark: null, problem: (error as Error).message };
    });
    if (!found.mark && found.sha === sha) {
      usedAt.set(filePath, at);
      return 'used';
    }
    if (!found.mark && quiet(filePath, await spans(context))) return 'used';
    usedAt.delete(filePath);
    if (found.mark) return 'left';
    if (found.sha !== undefined && !last) return 'stale';
    unsure(placeOf(filePath), found.problem ?? `${MAIN} keeps changing or can't be read`);
    return 'left';
  };
  return {
    uses,
    async used(listed, last, context) {
      if (!listed.some(({ filePath }) => guarded(filePath))) return [...listed];
      const met = await spans(context);
      const kept: (typeof listed)[number][] = [];
      for (const skill of listed)
        if (quiet(skill.filePath, met) || (await uses(skill, last, context)) === 'used')
          kept.push(skill);
      return kept;
    },
    async changed(path, context) {
      if (!guarded(path) || quiet(path, await spans(context))) return null;
      return check(path, context).then(
        ({ mark }) => mark,
        () => null
      );
    },
    back: (path, context) =>
      check(path, context).then(
        ({ sha, mark }) => sha !== undefined && mark === null,
        () => false
      ),
  };
}
