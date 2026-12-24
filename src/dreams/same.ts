import type { Context } from '@earendil-works/chord/context';
import { isThere } from './copy.ts';
import { asOwner, OTHER, type Place } from './hidden.ts';
import type { Shell } from './kernel.ts';
import { restIn } from './saved.ts';
import { ifThere } from './script.ts';
import { names, tree } from './trees.ts';

export const CLOSED = "the folder isn't open";

export class OtherFolder extends Error {
  constructor() {
    super(OTHER);
  }
}

async function isDir(shell: Shell, path: string, context: Context): Promise<boolean> {
  return (await ifThere(shell, '-d', path, ':', context)) !== undefined;
}

export async function otherFolder(
  shell: Shell,
  place: Pick<Place, 'live' | 'source'>,
  context: Context
): Promise<Error> {
  const there = await isThere(shell, place, context);
  return there ? new OtherFolder() : new Error(CLOSED);
}

export async function knows(
  shell: Shell,
  live: string,
  known: ReadonlyMap<string, string>,
  context: Context
): Promise<boolean> {
  if (!known.size || !(await isDir(shell, live, context))) return false;
  const { files } = await names(shell, live, context);
  const moved = [...known].filter(([path]) => !files.has(path));
  if (moved.length * 2 <= known.size) return true;
  const there = new Set((await tree(shell, live, context)).files.values());
  return moved.filter(([, hash]) => !there.has(hash)).length * 2 <= known.size;
}

export async function proven(
  shell: Shell,
  place: Place,
  context: Context,
  unsure = false
): Promise<boolean> {
  if (await isDir(shell, `${place.live}/${place.name}`, context)) return true;
  if (!place.source) return false;
  if (!(await isThere(shell, place, context))) throw new Error(CLOSED);
  const rest = await restIn(shell, place.saved, context);
  if (!rest && unsure) return false;
  if (!rest || !(await knows(shell, place.live, rest, context)))
    throw await otherFolder(shell, place, context);
  return false;
}

export const proofMade = (shell: Shell, place: Place, context: Context): Promise<void> =>
  asOwner(shell, { ...place, proof: '' }, ['mkdir -p -- "$hidden"'], context);
