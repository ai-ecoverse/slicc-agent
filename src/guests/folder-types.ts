import type { Context } from '@earendil-works/chord/context';
import { defineDoc } from '@earendil-works/pi-durable';
import { boundedDeltas } from '../checkpoints.ts';
import type { State } from '../state.ts';
import type { Blocked } from './compare.ts';
import type { Why } from './listing.ts';
import type { Look } from './names.ts';
import type { More } from './policy.ts';
import type { Suspect } from './suspects.ts';

export type GuestChange = {
  path: string;
  status: 'added' | 'modified' | 'deleted';
  size: number;
  version: string;
  look: Look;
  blocked?: Blocked;
  movedTo?: string;
  movedFrom?: string;
  arrived?: true;
  handle?: string;
};

export type GuestFolder = {
  id: string;
  seat: { id: string; label: string; agentId: string; ended: number | null };
  path: string | null;
  into: string | null;
  state: 'copying' | 'updating' | 'ready' | 'failed' | 'kept';
  progress?: { done: number; total: number };
  note?: string;
  until?: number;
  leaving?: true;
  changes: GuestChange[];
  more?: More;
};

export type Looked = {
  version: string;
  before: string | null;
  after: string | null;
  handle?: string;
  problem?: 'too-large' | 'not-text' | 'locked';
  executable?: { before: boolean; after: boolean };
  redacted?: true;
};

export type Outcome = { failed: { path: string; why: string }[] };

export type FolderPreview = {
  path: string;
  files: number;
  bytes: number;
  ignored: number;
  left: { path: string; why: Why; found?: Suspect; handle?: string }[];
  more?: number;
  newer?: { path: string; status: GuestChange['status'] }[];
  moreNewer?: number;
  handle?: string;
  refused?: string;
  locked?: true;
};

export type GuestFoldersState = { folders: GuestFolder[] };

export type GuestFolderRecord = {
  into: string | null;
  source?: string | null;
  settled: string[];
  noticed?: number;
  emptied?: number;
  taken?: string[];
};

export type CopyRecord = {
  id: string;
  seat: string;
  path: string;
  name: string;
  source: string | null;
  inode?: number | null;
  at: number;
  done: number;
  total: number;
  missed: string[];
  settled: string[];
  failed?: string;
  taken?: number;
  stored?: true;
  noticed?: number;
  updating?: { done: number; total: number };
  beside?: number;
  late?: string[];
  renewed?: true;
  short?: string;
};

export const GuestFoldersDoc = defineDoc<{
  since: number | null;
  folders: Record<string, GuestFolderRecord>;
  copies?: Record<string, CopyRecord>;
}>({
  kind: 'slicc.guest-folders',
  checkpointWhen: boundedDeltas,
  version: 1,
  scope: 'session',
  initial: () => ({ since: null, folders: {} }),
});

export type GuestSharing = { shares: boolean };

export interface GuestFolders {
  readonly state: State<GuestFoldersState>;
  readonly sharing: State<GuestSharing>;
  open(context: Context): Promise<void>;
  place(id: string, into: string, context: Context): Promise<void>;
  look(id: string, path: string, context: Context): Promise<Looked>;
  accept(
    id: string,
    items: readonly { path: string; handle: string }[],
    context: Context
  ): Promise<Outcome>;
  discard(
    id: string,
    items: readonly { path: string; version: string }[],
    context: Context
  ): Promise<Outcome>;
  offered(agentId: string, context: Context): Promise<string[]>;
  preview(agentId: string, path: string, context: Context): Promise<FolderPreview>;
  previewUpdate(id: string, context: Context): Promise<FolderPreview>;
  add(
    seat: string,
    folder: { preview: string; secrets?: readonly string[] },
    context: Context
  ): Promise<void>;
  takeBack(id: string, context: Context): Promise<void>;
  update(
    id: string,
    folder: { preview: string; secrets?: readonly string[] },
    context: Context
  ): Promise<void>;
  close(): void;
}

export class Refusal extends Error {
  readonly code = 'EINVAL';
}

export const CHANGED = 'It has changed since you opened it. Open it again.';
export const THEIRS = 'Your file there has changed since you opened this one. Open it again.';
export const ALONE =
  "Files that steer Sliccy, can run or can't be shown are accepted one by one. Open each of them first.";
export const MIXED =
  'Deleting is accepted on its own, so nothing was changed. Accept the other files first, then the deleted ones.';
export const GONE = "It isn't in the list any more, or it has changed. Open it again.";

export const UNREAD =
  "Some of this guest's files can't be read right now, so nothing was changed. SLICC tries again.";
export const LOST = "SLICC can't read its list of this copy any more.";

export const BROWSER_FULL =
  "This browser's own storage is full, so that didn't work. Make room in it, then try again.";

export const said = (error: unknown): string => {
  if (error instanceof Refusal) return error.message;
  const { code } = error as { code?: unknown };
  if (code === 'ENOSPC') return BROWSER_FULL;
  return typeof code === 'string' ? `That didn't work (${code}).` : "That didn't work.";
};

export type Was = { sha: string; executable: boolean } | null;

export type Seen = {
  folder: string;
  path: string;
  version: string;
  sha: string;
  executable: boolean;
  to: string;
  was: Was;
  alone: boolean;
  gone?: true;
};

export const equal = (a: Was, b: Was): boolean =>
  a?.sha === b?.sha && a?.executable === b?.executable;

export const wasOf = (file: Was): Was => file && { sha: file.sha, executable: file.executable };
