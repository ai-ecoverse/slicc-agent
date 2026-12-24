import type { Context } from '@earendil-works/chord/context';
import { quote } from '../kernel/env.ts';
import { asOwner, OTHER, type Place } from './hidden.ts';
import { run, type Shell } from './kernel.ts';
import { restIn } from './saved.ts';
import { names, tree } from './trees.ts';

export class OtherFolder extends Error {
  constructor() {
    super(OTHER);
  }
}

async function isDir(shell: Shell, path: string, context: Context): Promise<boolean> {
  return (await run(shell, `[ -d ${quote(path)} ]`, context)).code === 0;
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
  const rest = await restIn(shell, place.saved, context);
  if (!rest && unsure) return false;
  if (!rest || !(await knows(shell, place.live, rest, context))) throw new OtherFolder();
  return false;
}

export const proofMade = (shell: Shell, place: Place, context: Context): Promise<void> =>
  asOwner(shell, { ...place, proof: '' }, ['mkdir -p -- "$hidden"'], context);
