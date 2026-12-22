import type { Context } from '@earendil-works/chord/context';
import { defineDoc, type Harness } from '@earendil-works/pi-durable';
import { boundedDeltas } from '../checkpoints.ts';
import type { Present, Span } from './around.ts';

export type Why = 'guest' | 'unknown';

export type Mark = {
  digest: string;
  why: Why;
  names: string[];
  modified: number;
  problem?: string;
  mounted?: true;
};

export type Held = Present & { parts: Record<string, string> };

export type Mounted = { kind: 'file' | 'folder'; seen: number; held?: Held };

export type FileRecord = {
  digest: string;
  at: number;
  parts: Record<string, string>;
  text?: string;
  mark?: Mark;
  mounted?: Mounted;
};

export type FileTrust = {
  since: number | null;
  guests?: number;
  spans: Span[];
  files: Record<string, FileRecord>;
  wrote: Record<string, { sha: string; tag: string | null; at: number }>;
};

export const FileTrustDoc = defineDoc<FileTrust>({
  kind: 'slicc.file-trust',
  checkpointWhen: boundedDeltas,
  version: 1,
  scope: 'session',
  initial: () => ({ since: null, spans: [], files: {}, wrote: {} }),
});

export const hadGuests = async (
  harness: Pick<Harness, 'snapshot'>,
  context: Context
): Promise<boolean> => (await harness.snapshot(FileTrustDoc, context))?.guests !== undefined;
