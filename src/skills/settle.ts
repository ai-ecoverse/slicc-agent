import type { Context } from '@earendil-works/chord/context';
import type { SkillTrust } from '../files/skills.ts';
import { type Allow, readSkill, type SkillFiles } from './skills.ts';

export const ROUNDS = 3;

export function settling(
  trust: Pick<SkillTrust, 'uses'>,
  files: SkillFiles,
  context: Context,
  out?: Set<string>
): Allow {
  return async (skill) => {
    let current = skill;
    for (let round = 1; ; round++) {
      const use = await trust.uses(current, round === ROUNDS, context);
      if (use === 'used') return current;
      const again = use === 'stale' ? await readSkill(files, current, context) : undefined;
      if (!again) {
        out?.add(skill.filePath);
        return undefined;
      }
      current = again;
    }
  };
}
