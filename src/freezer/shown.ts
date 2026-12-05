import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { UNSCRUBBED } from '../secrets/device-text.ts';
import { displayCache } from '../secrets/display-cache.ts';
import { type Floor, Projection } from '../secrets/projection.ts';
import { scrubValues } from '../secrets/scrub.ts';
import { createState, type State } from '../state.ts';
import type { ImportProgress } from './v6.ts';

async function failures(texts: readonly string[], signal: AbortSignal): Promise<readonly string[]> {
  try {
    return await scrubValues(texts, { signal });
  } catch (error) {
    if (signal.aborted) throw error;
    return texts.map(() => UNSCRUBBED);
  }
}

const failed = (progress: ImportProgress) => progress.phase === 'failed';

const hidden = (progress: ImportProgress) =>
  failed(progress) ? { ...progress, text: '' } : progress;

export function shownImports(progress: State<ImportProgress>, floor?: Floor) {
  const state = createState<ImportProgress>(hidden(progress.value));
  const texts = displayCache(failures);
  let raw = progress.value;
  const projection = new Projection(
    floor,
    async (next: ImportProgress, signal) =>
      failed(next) ? { ...next, text: (await texts.read([next.text], signal))[0] as string } : next,
    (shown) => {
      const next = shown ?? hidden(raw);
      if (next !== state.value) state.replace(BACKGROUND_CONTEXT, next);
    },
    texts.clear
  );
  const set = (next: ImportProgress) => {
    raw = next;
    state.replace(BACKGROUND_CONTEXT, hidden(next));
    projection.set(next);
  };
  set(progress.value);
  const off = progress.subscribe(set);
  return {
    state: state as State<ImportProgress>,
    close() {
      off();
      projection.close();
    },
  };
}
