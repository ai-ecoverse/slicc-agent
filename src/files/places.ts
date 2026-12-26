import type { Context } from '@earendil-works/chord/context';
import type { InheritedTaint } from '../guests/guard.ts';
import { UNKNOWN } from '../guests/tags.ts';
import { type Present, type Span, together, within } from './around.ts';
import type { Placed, Times } from './digest.ts';
import type { FileRecord, FileTrust } from './doc.ts';

export interface PlaceTrust {
  marks(path: string, context: Context): Promise<InheritedTaint[]>;
  touched(path: string): Promise<number>;
  during(paths: readonly string[], from: number, context: Context): Promise<InheritedTaint[]>;
}

export interface PlaceTrustOptions {
  look: {
    place(path: string): Promise<Placed>;
    times(path: string): Promise<Times | undefined>;
  };
  byTime(
    doc: Readonly<FileTrust>,
    times: Times,
    placed: Placed,
    kept: FileRecord | undefined
  ): Present;
  now(): number;
  doc(context: Context): Promise<Readonly<FileTrust>>;
  spans(context: Context): Promise<readonly Span[]>;
}

export const PATHS_LOOKED = 200;

const taintsOf = ({ taints, unknown }: Present): InheritedTaint[] =>
  unknown && !taints.length ? [UNKNOWN] : taints;

export function placeTrust({ look, byTime, now, doc, spans }: PlaceTrustOptions): PlaceTrust {
  return {
    async marks(path, context) {
      const placed = await look.place(path);
      const times = (await look.times(path)) ?? { changed: placed.links, modified: placed.links };
      return taintsOf(byTime(await doc(context), times, placed, undefined));
    },
    async touched(path) {
      const times = await look.times(path);
      return times?.changed ?? times?.modified ?? 0;
    },
    async during(paths, from, context) {
      const met = await spans(context);
      if (!met.length) return [];
      if (paths.length > PATHS_LOOKED) return taintsOf(within(met, from, now(), null));
      const found: Present[] = [];
      for (const path of paths) {
        const { uids } = await look.place(path);
        found.push(within(met, from, now(), uids));
        const times = await look.times(path);
        for (const at of times ? [times.changed ?? times.modified, times.modified] : [])
          found.push(within(met, at, at, uids));
      }
      return taintsOf(together(found));
    },
  };
}
