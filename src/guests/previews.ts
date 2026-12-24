import { awaitWithContext, type Context, withCancel } from '@earendil-works/chord/context';
import { scrubValues } from '../secrets/scrub.ts';
import type { VaultState } from '../secrets/vault.ts';
import { vaultHold } from '../secrets/view.ts';
import type { State } from '../state.ts';
import { surely } from './carrying.ts';
import { type Checked, checked, type Entry, type Link, sizeOf } from './checking.ts';
import { within } from './clean-up.ts';
import { type Around, absent, each, landing } from './compare.ts';
import { equal, type FolderPreview, Refusal, said } from './folder-types.ts';
import type { OwnerSide, Target } from './into.ts';
import { linkedIn, type Origin, originAt } from './links.ts';
import { listed } from './listing.ts';
import { type Base, takenAs } from './rows.ts';
import { isCredentials } from './suspects.ts';

export type Previewed = {
  agentId: string;
  path: string;
  source: string | null;
  inode?: number | null | undefined;
  files: Entry[];
  links: Link[];
  secrets: ReadonlyMap<string, Entry>;
  copy?: string;
  gone?: string[];
};

export interface PreviewsOptions {
  owner: Pick<OwnerSide, 'place' | 'picked' | 'homeOf'>;
  around(context: Context): Promise<Around>;
  floor?: State<VaultState> | undefined;
  free?: (() => Promise<number | undefined>) | undefined;
}

export type Before = {
  copy: string;
  base: Base;
  taken: ReadonlySet<string>;
  origin(): Promise<Origin>;
};

const KEPT = 100;
const KEPT_FILES = 200_000;
const SHOWN = 200;
const OFFERED = 100;
const PREVIEW_MS = 5 * 60_000;
const OFFER_MS = 15_000;
const MB = 1024 * 1024;

const LOCKED =
  "Unlock the vault first. Without it, SLICC can't check these files for your secrets.";
const WAITING = "The vault isn't ready yet, and SLICC needs it to check these files. Try again.";
const NO_FOLDER = 'There is no such folder.';
const CREDENTIALS = "This folder holds credentials, so it can't be copied for a guest.";
export const LOOK_AGAIN = 'Look at the folder again.';
const REPLACED = 'Another folder was picked since.';
const TOO_SLOW = 'Checking this folder takes more than 5 minutes. Pick a smaller one.';

class Held extends Refusal {}

export async function freeSpace(): Promise<number | undefined> {
  const estimate = await globalThis.navigator?.storage?.estimate?.().catch(() => undefined);
  if (estimate?.quota === undefined || estimate.usage === undefined) return undefined;
  return estimate.quota - estimate.usage;
}

export async function spaceFor(
  bytes: number,
  free: PreviewsOptions['free'] = freeSpace
): Promise<void> {
  const left = await free();
  const needed = 2 * bytes;
  if (left === undefined || left >= needed) return;
  const [want, have] = [needed, left].map((size) => Math.ceil(size / MB));
  throw new Refusal(`A copy needs ${want} MB of free space, and this browser has ${have} MB.`);
}

export const unlocked = (floor: State<VaultState> | undefined) => (): void => {
  const hold = vaultHold(floor?.value);
  if (hold) throw new Held(hold.reason === 'locked' ? LOCKED : WAITING);
};

const none = (path: string): FolderPreview => ({ path, files: 0, bytes: 0, ignored: 0, left: [] });

const byPath = (a: { path: string }, b: { path: string }): number => (a.path < b.path ? -1 : 1);

function rowsOf({ secrets, left }: Checked, handles: ReadonlyMap<Entry, string>) {
  const never = left.filter(({ why }) => why === 'secret');
  const others = left.filter(({ why }) => why !== 'secret');
  return [
    ...[...secrets].sort(byPath).map((secret) => ({
      path: secret.path,
      why: 'secret' as const,
      found: secret.found,
      handle: handles.get(secret) as string,
    })),
    ...never.sort(byPath),
    ...others.sort(byPath),
  ];
}

function lately() {
  const kept = new Map<string, Previewed>();
  return {
    find: (handle: string): Previewed | undefined => kept.get(handle),
    keep(handle: string, seen: Previewed): void {
      kept.set(handle, seen);
      let entries = [...kept.values()].reduce((sum, one) => sum + one.files.length, 0);
      for (const [old, { files }] of kept) {
        if (old === handle || (kept.size <= KEPT && entries <= KEPT_FILES)) break;
        entries -= files.length;
        kept.delete(old);
      }
    },
  };
}

type Newer = { path: string; status: 'added' | 'modified' | 'deleted' }[];

async function newerThan(
  { base, taken }: Pick<Before, 'base' | 'taken'>,
  seen: Checked,
  { client, into }: Target
): Promise<{ fresh: Checked; gone: string[]; newer: Newer }> {
  const has = new Set<string>();
  await each([...seen.files, ...seen.secrets], async (entry) => {
    const known = equal(base.files.get(entry.path) ?? null, entry);
    if (known || taken.has(await takenAs(entry.path, entry))) has.add(entry.path);
  });
  const same = ({ path }: Entry) => has.has(path);
  const fresh: Checked = {
    ...seen,
    files: seen.files.filter((entry) => !same(entry)),
    secrets: seen.secrets.filter((entry) => !same(entry)),
    links: seen.links.filter(({ path }) => !base.links.has(path)),
  };
  const known = new Set([...seen.files, ...seen.secrets].map(({ path }) => path));
  const spot = landing(client.fs, into);
  const gone: string[] = [];
  await each([...base.files], async ([path, copied]) => {
    if (known.has(path) || copied.gone || taken.has(await takenAs(path, null))) return;
    if ((await spot(path)) !== 'file') gone.push(path);
  });
  const newer: Newer = [
    ...[...fresh.files, ...fresh.links].map(({ path }) => ({
      path,
      status: base.files.has(path) ? ('modified' as const) : ('added' as const),
    })),
    ...gone.map((path) => ({ path, status: 'deleted' as const })),
  ].sort(byPath);
  return { fresh, gone, newer };
}

export function previews({ owner, around, floor, free }: PreviewsOptions) {
  const kept = lately();
  const going = new Map<string, (reason: Error) => void>();
  const open = unlocked(floor);
  const placed = async (
    agentId: string,
    path: string,
    near: Around,
    origin?: Origin
  ): Promise<Target> => {
    const seat = { agentId };
    const to = await (origin
      ? owner.picked(path, seat, near, origin)
      : owner.place(path, seat, near));
    if (isCredentials(to.into)) throw new Refusal(CREDENTIALS);
    const stat = await to.client.fs.lstat(to.into).catch((error: unknown) => absent(error, null));
    if (!stat?.isDirectory) throw new Refusal(NO_FOLDER);
    return to;
  };
  const look = async (
    agentId: string,
    path: string,
    before: Before | undefined,
    context: Context
  ): Promise<FolderPreview> => {
    open();
    const known = await before?.origin();
    const to = await placed(agentId, path, await around(context), known);
    const { client, into, home, source, inode } = to;
    const still = async () => {
      const origin = known ?? originAt(source, LOOK_AGAIN);
      await owner.picked(into, { agentId }, await around(context), origin);
    };
    const scan = async () => {
      const listing = await listed(client, into, home, context);
      const all = await checked(client.fs, into, listing, { open }, context);
      return { all, update: before && (await newerThan(before, all, to)) };
    };
    const { all, update } = await surely(scan(), still);
    await still();
    const seen = update?.fresh ?? all;
    const bytes = sizeOf(seen.files);
    await spaceFor(bytes, free);
    const handles = new Map(seen.secrets.map((secret) => [secret, crypto.randomUUID()]));
    const rows = rowsOf(seen, handles);
    const signal = context.abortSignal ? { signal: context.abortSignal } : {};
    const newer = update?.newer ?? [];
    const { newer: named, ...shown } = await scrubValues(
      { path: into, left: rows.slice(0, SHOWN), newer: newer.slice(0, SHOWN) },
      signal
    );
    open();
    const { files, links, ignored } = seen;
    const result: FolderPreview = {
      ...shown,
      files: files.length + links.length,
      bytes,
      ignored,
      ...(rows.length > SHOWN ? { more: rows.length - SHOWN } : {}),
      ...(update ? { newer: named } : {}),
      ...(newer.length > SHOWN ? { moreNewer: newer.length - SHOWN } : {}),
    };
    if (!result.files && !seen.secrets.length && !newer.length) return result;
    const handle = crypto.randomUUID();
    const secrets = new Map([...handles].map(([entry, one]) => [one, entry]));
    const about = before && update ? { copy: before.copy, gone: update.gone } : {};
    kept.keep(handle, { agentId, path: into, source, inode, files, links, secrets, ...about });
    return { ...result, handle };
  };
  return {
    find: kept.find,
    async preview(
      agentId: string,
      path: string,
      context: Context,
      before?: Before
    ): Promise<FolderPreview> {
      going.get(agentId)?.(new Refusal(REPLACED));
      const { context: using, cancel } = withCancel(context);
      going.set(agentId, cancel);
      const timer = setTimeout(() => cancel(new Refusal(TOO_SLOW)), PREVIEW_MS);
      try {
        return await awaitWithContext(look(agentId, path, before, using), using);
      } catch (error) {
        const locked = error instanceof Held && vaultHold(floor?.value)?.reason === 'locked';
        return { ...none(path), refused: said(error), ...(locked ? { locked: true } : {}) };
      } finally {
        clearTimeout(timer);
        if (going.get(agentId) === cancel) going.delete(agentId);
      }
    },
    offered: (agentId: string, context: Context): Promise<string[]> =>
      within(OFFER_MS, context, async (using) => {
        open();
        const { client, home } = await owner.homeOf({ agentId });
        const near = await around(using);
        const found: string[] = [];
        const dirs = [home, '/mnt'];
        const paths = new Set(linkedIn(dirs, near.mounts).sort());
        for (const dir of dirs) {
          const names = await client.fs.readdir(dir).catch(() => []);
          for (const name of names.sort()) if (!name.startsWith('.')) paths.add(`${dir}/${name}`);
        }
        for (const path of paths) {
          using.abortSignal?.throwIfAborted();
          if (found.length >= OFFERED) break;
          const stat = await client.fs.lstat(path).catch(() => null);
          const to = stat?.isDirectory && (await placed(agentId, path, near).catch(() => null));
          if (to && to.into === path) found.push(path);
        }
        found.sort();
        const shown = await scrubValues(found);
        return found.filter((path, at) => shown[at] === path);
      }),
  };
}

export type Previews = ReturnType<typeof previews>;
