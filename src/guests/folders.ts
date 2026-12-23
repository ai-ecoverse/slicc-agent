import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { WatchHandle } from '@earendil-works/chord/watch';
import type { Harness } from '@earendil-works/pi-durable';
import { queue } from '../files/trust.ts';
import { textHash } from '../memory/origin.ts';
import { Projection } from '../secrets/projection.ts';
import { scrubHold, scrubValues } from '../secrets/scrub.ts';
import { type VaultState, WAITING } from '../secrets/vault.ts';
import { vaultHold } from '../secrets/view.ts';
import { createState, type State } from '../state.ts';
import { accountOf } from './account.ts';
import type { GuestAccounts } from './accounts.ts';
import { within } from './clean-up.ts';
import {
  landing,
  MAX_FOUND,
  MAX_TEXT,
  type Read,
  readGuests,
  readOwners,
  remembering,
} from './compare.ts';
import {
  ALONE,
  CHANGED,
  equal,
  GONE,
  type GuestFolder,
  type GuestFolderRecord,
  type GuestFolders,
  GuestFoldersDoc,
  type GuestFoldersState,
  type Looked,
  type Outcome,
  Refusal,
  type Seen,
  said,
  wasOf,
} from './folder-types.ts';
import { type OwnerSideOptions, ownerSide, type Target } from './into.ts';
import { unseenIn } from './names.ts';
import { DAY_MS } from './policy.ts';
import { type PreviewsOptions, previews } from './previews.ts';
import { groupOf, type Row, rowsOf, settledIn, versionOf } from './rows.ts';
import { GuestsDoc, liveSeat, type SeatRecord, seatIn } from './seats.ts';

export interface GuestFoldersOptions extends OwnerSideOptions {
  harness: Pick<Harness, 'commit' | 'snapshot' | 'watchDoc'>;
  accounts: Pick<GuestAccounts, 'files' | 'around' | 'onWork'>;
  floor?: State<VaultState>;
  now?: () => number;
  reloadMs?: number;
  free?: PreviewsOptions['free'];
}

export const KEPT_MS = 7 * DAY_MS;
const SETTLED = 5000;
const HANDLES = 5000;
const SCAN_MS = 60_000;
const FILE_MS = 15_000;
const VAULT_MS = 5000;
const RELOAD_MS = 500;

const LOCKED = "Unlock the vault to see these files. Until then, secrets in them can't be masked.";
const CHECKING = 'SLICC is checking these names for secrets.';
const CUT = `There are more than ${MAX_FOUND} files, so not all of them are compared.`;

type Raw = Omit<GuestFolder, 'changes'> & { changes: Row[] };

type Shown = { folder: GuestFolder; rows: Map<string, Row> };

function handles() {
  const salt = crypto.randomUUID();
  const known = new Map<string, Seen>();
  return {
    find: (handle: string) => known.get(handle),
    async issue(seen: Seen): Promise<string> {
      const handle = await textHash(JSON.stringify([salt, seen]));
      known.delete(handle);
      known.set(handle, seen);
      const [oldest] = known.keys();
      if (known.size > HANDLES) known.delete(oldest as string);
      return handle;
    },
  };
}

async function shownOf(raw: Raw, signal: AbortSignal): Promise<Shown> {
  const { seat, into, note, changes } = raw;
  const texts = await scrubValues(
    { label: seat.label, into, note: note ?? '', paths: changes.map(({ raw: path }) => path) },
    { signal }
  );
  const rows = new Map<string, Row>();
  for (const [i, change] of changes.entries()) {
    const base = texts.paths[i] as string;
    let path = base;
    for (let n = 2; rows.has(path); n++) path = `${base} (${n})`;
    rows.set(path, { ...change, path });
  }
  const folder: GuestFolder = {
    ...raw,
    seat: { ...seat, label: texts.label },
    into: texts.into,
    ...(note === undefined ? {} : { note: texts.note }),
    changes: [...rows.values()].map(({ raw: _raw, seen: _seen, ...change }) => change),
  };
  return { folder, rows };
}

function panelOf(floor: State<VaultState> | undefined) {
  const state = createState<GuestFoldersState>({ folders: [] });
  let shown = new Map<string, Shown>();
  let latest: readonly Raw[] = [];
  const locked = () => vaultHold(floor?.value) !== null;
  const publish = (next: readonly Shown[]) => {
    shown = new Map(next.map((one) => [one.folder.id, one]));
    state.replace(BACKGROUND_CONTEXT, { folders: next.map(({ folder }) => folder) });
  };
  const masked = ({ more: _more, ...raw }: Raw): Shown => ({
    rows: new Map(),
    folder: {
      ...raw,
      seat: { ...raw.seat, label: WAITING },
      into: null,
      state: 'failed',
      note: locked() ? LOCKED : CHECKING,
      changes: [],
    },
  });
  const mask = () => publish(latest.map(masked));
  const projection = new Projection<readonly Raw[], Shown[]>(
    floor,
    (raws, signal) => Promise.all(raws.map((raw) => shownOf(raw, signal))),
    { retain: publish, mask }
  );
  return {
    state,
    locked,
    find: (id: string) => shown.get(id),
    set(raws: readonly Raw[]) {
      latest = raws;
      if (locked()) mask();
      projection.set(raws);
    },
    close: () => projection.close(),
  };
}

type DocValue = { since: number | null; folders: Record<string, GuestFolderRecord> };

function recordsOf(harness: GuestFoldersOptions['harness']) {
  const none = (): GuestFolderRecord => ({ into: null, settled: [] });
  const all = async (context: Context) =>
    (await harness.snapshot(GuestFoldersDoc, context)) as DocValue;
  return {
    since: async (context: Context) => (await all(context)).since as number,
    async of(seat: string, context: Context): Promise<GuestFolderRecord> {
      const { folders } = await all(context);
      return (Object.hasOwn(folders, seat) && folders[seat]) || none();
    },
    change: (seat: string, change: (record: GuestFolderRecord) => void) =>
      harness.commit(async (tx) => {
        const { seats } = await tx.doc(GuestsDoc);
        const { folders } = await tx.doc(GuestFoldersDoc);
        for (const id of Object.keys(folders)) if (!seatIn(seats, id)) delete folders[id];
        const record = (Object.hasOwn(folders, seat) && folders[seat]) || none();
        change(record);
        folders[seat] = { ...record, settled: record.settled.slice(-SETTLED) };
      }, BACKGROUND_CONTEXT),
  };
}

type Sides = { path: string; file: Read; theirs: Read | null; to: Target | null; free: boolean };

function problemOf({ file, theirs }: Sides, readable: boolean): Looked['problem'] {
  if (!readable) return 'locked';
  const hidden = [file, theirs].find((one) => one?.text === null);
  if (!hidden) return undefined;
  return hidden.size > MAX_TEXT ? 'too-large' : 'not-text';
}

function lookedAt(sides: Sides, texts: readonly (string | null)[] | null) {
  const { path, file, theirs, to, free } = sides;
  const problem = problemOf(sides, texts !== null);
  const group = groupOf(path, to, file);
  const [before = null, after = null] = texts ?? [];
  const was = theirs?.executable ?? false;
  const same = before === (theirs?.text ?? null) && after === file.text;
  const looked: Omit<Looked, 'version'> = {
    before,
    after,
    ...(problem ? { problem } : {}),
    ...(file.executable === was ? {} : { executable: { before: was, after: file.executable } }),
    ...(texts && !same ? { redacted: true } : {}),
  };
  const can = free && problem !== 'locked' && !(problem && group === 'steers');
  return { looked, can, alone: group !== null || !file.plain };
}

function comparer({
  accounts,
  records,
  picked,
  files,
  issue,
  now,
}: Pick<GuestFoldersOptions, 'accounts'> & {
  records: ReturnType<typeof recordsOf>;
  picked(seat: SeatRecord, context: Context): Promise<Target | null>;
  files: ReturnType<typeof remembering>;
  issue(seen: Seen): Promise<string>;
  now(): number;
}) {
  return async (seat: SeatRecord, since: number): Promise<Raw | null> => {
    const { id, label, agentId } = seat;
    const ended = liveSeat(seat, now()) ? null : (seat.revoked ?? (seat.expiresAt as number));
    const until = ended === null ? undefined : Math.max(ended, since) + KEPT_MS;
    if (until !== undefined && until <= now()) return null;
    const { key } = await accountOf(id);
    const base = {
      id: key,
      seat: { id, label, agentId, ended },
      path: null,
      into: null,
      ...(until === undefined ? {} : { until }),
    };
    const failed = (note: string): Raw => ({ ...base, state: 'failed', note, changes: [] });
    const work = async (using: Context): Promise<Raw | null> => {
      const source = await accounts.files(seat, using);
      if (!source) return null;
      if ('why' in source) return failed(source.why);
      const [place] = await Promise.allSettled([picked(seat, using)]);
      const to = place.status === 'fulfilled' ? place.value : null;
      const settled = new Set((await records.of(id, using)).settled);
      const parts = { key, source, to, settled, files, issue };
      const { cut, ...rows } = await rowsOf(parts, using.abortSignal);
      const note = place.status === 'rejected' ? said(place.reason) : cut ? CUT : undefined;
      return {
        ...base,
        into: to?.into ?? null,
        state: ended === null ? 'ready' : 'kept',
        ...(note === undefined ? {} : { note }),
        ...rows,
      };
    };
    return within(SCAN_MS, BACKGROUND_CONTEXT, work).catch((error: unknown) => failed(said(error)));
  };
}

export async function createGuestFolders(options: GuestFoldersOptions): Promise<GuestFolders> {
  const { harness, accounts } = options;
  const now = options.now ?? Date.now;
  await harness.commit(async (tx) => {
    (await tx.doc(GuestFoldersDoc)).since ??= now();
  }, BACKGROUND_CONTEXT);
  const panel = panelOf(options.floor);
  const files = remembering();
  const { find, issue } = handles();
  const serial = queue();
  const owner = ownerSide(options);
  const records = recordsOf(harness);
  const { floor, free } = options;
  const { offered, preview } = previews({ owner, around: accounts.around, floor, free });

  const pickedFor = async (seat: SeatRecord, context: Context): Promise<Target | null> => {
    const { into } = await records.of(seat.id, context);
    return into ? owner.picked(into, seat, await accounts.around(context)) : null;
  };
  const compared = comparer({ accounts, records, picked: pickedFor, files, issue, now });
  const scan = async () => {
    const { seats = {} } = (await harness.snapshot(GuestsDoc, BACKGROUND_CONTEXT)) ?? {};
    const since = await records.since(BACKGROUND_CONTEXT);
    const raws: Raw[] = [];
    files.turn();
    for (const seat of Object.values(seats).sort((a, b) => a.createdAt - b.createdAt)) {
      const raw = await compared(seat, since);
      if (raw) raws.push(raw);
    }
    panel.set(raws);
  };
  const rescan = () => scan().catch(() => undefined);

  const located = async (id: string, context: Context) => {
    const shown = panel.find(id);
    const seats = (await harness.snapshot(GuestsDoc, context))?.seats;
    const seat = seatIn(seats, shown?.folder.seat.id ?? null);
    if (!shown || !seat) throw new Refusal(GONE);
    return { seat, rows: shown.rows };
  };
  const reading = async (seat: SeatRecord, path: string, context: Context): Promise<Read> => {
    const source = await accounts.files(seat, context);
    if (!source || 'why' in source) throw new Refusal(source?.why ?? GONE);
    const file = await readGuests(source, path);
    if (!file || 'blocked' in file) throw new Refusal(CHANGED);
    return file;
  };
  const shownTexts = async ({ file, theirs }: Sides, context: Context) => {
    if (panel.locked()) return null;
    return within(VAULT_MS, context, async ({ abortSignal }) => {
      await scrubHold().ready(abortSignal);
      const signal = abortSignal ? { signal: abortSignal } : {};
      return scrubValues([theirs?.text ?? null, file.text], signal);
    }).catch(() => null);
  };

  const look = async (id: string, shownPath: string, context: Context): Promise<Looked> => {
    const { seat, rows } = await located(id, context);
    const path = rows.get(shownPath)?.raw;
    if (path === undefined) throw new Refusal(GONE);
    const file = await reading(seat, path, context);
    const to = await pickedFor(seat, context);
    const end = to && `${to.into}/${path}`;
    const spot = to && (await landing(to.client.fs, to.into)(path));
    const theirs = to && end && spot === 'file' ? await readOwners(to.client.fs, end) : null;
    const free = spot !== null && spot !== 'clash' && !unseenIn(path, to?.mounted ?? false);
    const sides = { path, file, theirs, to, free };
    const { looked, can, alone } = lookedAt(sides, await shownTexts(sides, context));
    const version = await versionOf(path, file);
    if (!can || !end) return { version, ...looked };
    const { sha, executable } = file;
    const about = { folder: id, path, version, sha, executable, to: end };
    return { version, ...looked, handle: await issue({ ...about, was: wasOf(theirs), alone }) };
  };

  const settling = async (
    seat: SeatRecord,
    items: readonly { path: string; settle(): Promise<string> }[]
  ): Promise<Outcome> => {
    const failed: Outcome['failed'] = [];
    const done: string[] = [];
    for (const { path, settle } of items)
      await settle().then(
        (settled) => done.push(settled),
        (error: unknown) => failed.push({ path, why: said(error) })
      );
    if (done.length) await records.change(seat.id, ({ settled }) => void settled.push(...done));
    await rescan();
    return { failed };
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  let opened: Promise<void> | undefined;
  let watch: WatchHandle<unknown> | undefined;
  const later = () => {
    if (!opened) return;
    clearTimeout(timer);
    timer = setTimeout(() => void serial(rescan), options.reloadMs ?? RELOAD_MS);
  };
  const off = accounts.onWork(later);
  const start = async () => {
    watch ??= await harness.watchDoc(GuestsDoc, BACKGROUND_CONTEXT);
    watch?.start(async () => later());
    await serial(scan);
  };
  const plainly = (error: unknown): never => {
    throw new Refusal(said(error));
  };

  return {
    state: panel.state,
    open() {
      opened ??= start().catch((error: unknown) => {
        opened = undefined;
        plainly(error);
      });
      return opened;
    },
    place: (id, into, context) =>
      serial(async () => {
        const { seat } = await located(id, context);
        const to = await owner.place(String(into), seat, await accounts.around(context));
        await records.change(seat.id, (record) => {
          record.into = to.into;
        });
        await rescan();
      }).catch(plainly),
    look: (id, path, context) =>
      within(FILE_MS, context, (using) => look(id, path, using)).catch(plainly),
    accept: (id, items, context) =>
      serial(async () => {
        const { seat } = await located(id, context);
        const wanted = items.map(({ path, handle }) => ({ path, seen: find(handle) }));
        if (wanted.length > 1 && wanted.some(({ seen }) => seen?.alone)) throw new Refusal(ALONE);
        const { into } = await records.of(seat.id, context);
        const around = await accounts.around(context);
        const take = async (seen: Seen | undefined, using: Context) => {
          if (seen?.folder !== id) throw new Refusal(GONE);
          const file = await reading(seat, seen.path, using);
          if (!equal(file, seen)) throw new Refusal(CHANGED);
          await owner.put(file.bytes, { into, seen, seat }, around, using);
          return settledIn(seen.version, into as string);
        };
        return settling(
          seat,
          wanted.map(({ path, seen }) => ({
            path,
            settle: () => within(FILE_MS, context, (using) => take(seen, using)),
          }))
        );
      }).catch(plainly),
    discard: (id, items, context) =>
      serial(async () => {
        const { seat, rows } = await located(id, context);
        return settling(
          seat,
          items.map(({ path, version }) => ({
            path,
            async settle() {
              if (rows.get(path)?.version !== version) throw new Refusal(GONE);
              return version;
            },
          }))
        );
      }).catch(plainly),
    offered: (agentId, context) => offered(String(agentId), context).catch(plainly),
    preview: (agentId, path, context) => preview(String(agentId), String(path), context),
    close() {
      opened = undefined;
      off();
      clearTimeout(timer);
      panel.close();
      void watch?.stop();
    },
  };
}
