import { each } from './compare.ts';
import { equal } from './folder-types.ts';
import type { Plan } from './plans.ts';
import { besideNames, guestsAt, plain, type There } from './updating.ts';

const shaAt = (there: There): string | null =>
  there === null || there === 'other' ? null : there.sha;

export async function ended(
  before: Plan,
  next: Plan,
  copy: Parameters<typeof guestsAt>[0]
): Promise<Plan> {
  const look = guestsAt(copy);
  const base = new Map(before.files.map((file) => [file.path, file]));
  const beside = new Map((before.beside ?? []).map(({ path, sha }) => [path, sha]));
  await each(next.gone ?? [], async (path) => {
    if ((await look(path)) === null) base.delete(path);
  });
  await each(next.files, async (file) => {
    const { path, sha } = file;
    const there = await look(path);
    if (there !== 'other' && equal(there, file)) base.set(path, plain(file));
    else
      for (const name of besideNames(path))
        if (beside.get(name) === sha && shaAt(await look(name)) === sha)
          base.set(path, { ...plain(file), seen: shaAt(there) });
  });
  return { ...before, files: [...base.values()] };
}
