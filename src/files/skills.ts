import type { Context } from '@earendil-works/chord/context';
import { quietSince, type Span } from './around.ts';
import type { Looked } from './digest.ts';
import type { Mark } from './doc.ts';

export type Listed = { filePath: string; sha: string };

export interface SkillTrust {
  uses(path: string, sha: string, context: Context): Promise<boolean>;
  used<T extends Listed>(listed: readonly T[], context: Context): Promise<T[]>;
  changed(path: string, context: Context): Promise<Mark | null>;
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
  now(): number;
}

const MAIN = 'SKILL.md';

export const guarded = (path: string): boolean => /^\/(?:home|scoops)\//.test(path);

export const placeOf = (path: string): string =>
  path.endsWith(`/${MAIN}`) ? path.slice(0, path.lastIndexOf('/')) : path;

export function skillTrust({ look, decide, spans, now }: SkillTrustOptions): SkillTrust {
  const usedAt = new Map<string, number>();
  const check = async (path: string, context: Context) => {
    const place = placeOf(path);
    const whole = place !== path;
    const looked = await (whole ? look.folder(place) : look.file(place));
    const main = looked.parts.find(({ rel }) => rel === (whole ? MAIN : ''));
    return { sha: main?.sha, mark: await decide(place, looked, undefined, context) };
  };
  const quiet = (path: string, met: readonly Span[]) => quietSince(met, usedAt.get(path) ?? 0);
  const uses = async (path: string, sha: string, context: Context) => {
    if (!guarded(path)) return true;
    const at = now();
    const found = await check(path, context).catch(() => undefined);
    const used = found?.sha === sha && found.mark === null;
    if (used) usedAt.set(path, at);
    else usedAt.delete(path);
    return used;
  };
  return {
    uses,
    async used(listed, context) {
      if (!listed.some(({ filePath }) => guarded(filePath))) return [...listed];
      const met = await spans(context);
      const kept: (typeof listed)[number][] = [];
      for (const skill of listed)
        if (quiet(skill.filePath, met) || (await uses(skill.filePath, skill.sha, context)))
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
  };
}
