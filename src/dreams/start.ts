import type { Context } from '@earendil-works/chord/context';
import type { Harness } from '@earendil-works/pi-durable';
import { textHash } from '../memory/origin.ts';
import type { WriteGuard } from '../memory/store.ts';
import { DreamsDoc } from './state.ts';

export async function begin(
  harness: Harness,
  id: string,
  text: string | null,
  context: Context
): Promise<void> {
  const hash = text === null ? null : await textHash(text);
  await harness.commit(async (tx) => {
    (await tx.doc(DreamsDoc)).start = { id, hash };
  }, context);
}

export function guardOf(harness: Harness, id: string, context: Context): WriteGuard {
  return {
    async current(text) {
      const start = (await harness.snapshot(DreamsDoc, context))?.start;
      return start?.id === id && start.hash === (await textHash(text));
    },
    async wrote(tx, text) {
      (await tx.doc(DreamsDoc)).start = { id, hash: await textHash(text) };
    },
  };
}
