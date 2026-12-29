import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { WatchHandle } from '@earendil-works/chord/watch';
import type { Harness } from '@earendil-works/pi-durable';
import type { Agents } from '../agents.ts';
import { queue } from '../files/trust.ts';
import { textHash } from '../memory/origin.ts';
import { Projection } from '../secrets/projection.ts';
import { scrubValues } from '../secrets/scrub.ts';
import { type VaultState, WAITING } from '../secrets/vault.ts';
import { vaultHold } from '../secrets/view.ts';
import { createState, type State } from '../state.ts';
import { accountOf, copiesText } from './account.ts';
import type { Described, GuestAccounts } from './accounts.ts';
import { adder, planUpdate } from './adding.ts';
import { within } from './clean-up.ts';
import { remembering } from './compare.ts';
import { copying, unfinished } from './copying.ts';
import { expiring } from './expiry.ts';
import {
  ALONE,
  type CopyRecord,
  GONE,
  type GuestFolder,
  type GuestFolderRecord,
  type GuestFolders,
  GuestFoldersDoc,
  type GuestFoldersState,
  type GuestSharing,
  MIXED,
  type Outcome,
  Refusal,
  type Seen,
  said,
} from './folder-types.ts';
import { type OwnerSideOptions, ownerSide } from './into.ts';
import { looking } from './looking.ts';
import { planStore, type Rooted } from './plans.ts';
import { type PreviewsOptions, previews } from './previews.ts';
import { recognising } from './recognising.ts';
import { type Base, type Row, rowsOf } from './rows.ts';
import { GuestsDoc, liveSeat, seatIn } from './seats.ts';
import {
  copyingOf,
  dueAt,
  endedAt,
  isFolder,
  noteOf,
  type Spot,
  type Spots,
  spotsOf,
  stateOf,
  steadily,
  untilOf,
  walkOf,
} from './spots.ts';

export interface GuestFoldersOptions extends OwnerSideOptions {
  harness: Pick<Harness, 'commit' | 'snapshot' | 'watchDoc'>;
  agents: Pick<Agents, 'state' | 'onChange'>;
  accounts: Pick<
    GuestAccounts,
    | 'files'
    | 'around'
    | 'onWork'
    | 'describe'
    | 'aside'
    | 'busy'
    | 'inside'
    | 'kept'
    | 'quiet'
    | 'room'
    | 'rooted'
  >;
  root: Rooted;
  floor?: State<VaultState>;
  now?: () => number;
  reloadMs?: number;
  free?: PreviewsOptions['free'];
  retryMs?: number;
}

const SETTLED = 5000;
const HANDLES = 5000;
const SCAN_MS = 60_000;
const FILE_MS = 15_000;
const RELOAD_MS = 500;

const LOCKED = "Unlock the vault to see these files. Until then, secrets in them can't be masked.";
const CHECKING = 'SLICC is checking these names for secrets.';
const COPY_GONE = "The guest's copy isn't there any more, or it has another name now.";
const KEEPING = 'SLICC is keeping what the guest changed.';
const BUSY = "SLICC is working on this guest's files.";
const UPDATING = 'This copy is being updated. Try again once that is done.';
const NOT_NOW = "This copy can't be updated right now.";
const BACK = "This copy isn't with the guest any more.";
const A_COPY = "This is a copy of your folder, so its files can't go anywhere else.";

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
  const { seat, path: from, into, note, changes } = raw;
  const texts = await scrubValues(
    {
      label: seat.label,
      from,
      into,
      note: note ?? '',
      paths: changes.map(({ raw: path }) => path),
      moved: changes.map(({ movedTo, movedFrom = '' }) => movedTo ?? movedFrom),
    },
    { signal }
  );
  const rows = new Map<string, Row>();
  for (const [i, change] of changes.entries()) {
    const base = texts.paths[i] as string;
    let path = base;
    for (let n = 2; rows.has(path); n++) path = `${base} (${n})`;
    rows.set(path, { ...change, path });
  }
  const names = new Map([...rows.values()].map(({ raw: path, path: name }) => [path, name]));
  const shown = [...rows.values()].map(({ raw: _raw, seen: _seen, ...change }, i) => {
    const { movedTo, movedFrom } = change;
    const named = (path: string) => names.get(path) ?? (texts.moved[i] as string);
    if (movedTo !== undefined) return { ...change, movedTo: named(movedTo) };
    return movedFrom === undefined ? change : { ...change, movedFrom: named(movedFrom) };
  });
  const folder: GuestFolder = {
    ...raw,
    seat: { ...seat, label: texts.label },
    path: texts.from,
    into: texts.into,
    ...(note === undefined ? {} : { note: texts.note }),
    changes: shown,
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
  const masked = ({ more: _more, leaving: _leaving, ...raw }: Raw): Shown => ({
    rows: new Map(),
    folder: {
      ...raw,
      seat: { ...raw.seat, label: WAITING },
      path: raw.path && WAITING,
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

type DocValue = {
  since: number | null;
  folders: Record<string, GuestFolderRecord>;
  copies?: Record<string, CopyRecord>;
};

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
    copies: async (context: Context): Promise<CopyRecord[]> =>
      Object.values((await all(context)).copies ?? {}).sort((a, b) => a.at - b.at),
    addCopy: (copy: CopyRecord) =>
      harness.commit(async (tx) => {
        const doc = await tx.doc(GuestFoldersDoc);
        doc.copies = { ...doc.copies, [copy.id]: copy };
      }, BACKGROUND_CONTEXT),
    changeCopy: (id: string, change: (copy: CopyRecord) => void) =>
      harness.commit(async (tx) => {
        const copy = (await tx.doc(GuestFoldersDoc)).copies?.[id];
        if (!copy) return;
        change(copy);
        copy.settled = copy.settled.slice(-SETTLED);
      }, BACKGROUND_CONTEXT),
    takeBack: (id: string, at: number) =>
      harness.commit(async (tx) => {
        const { copies, folders } = await tx.doc(GuestFoldersDoc);
        const copy = copies?.[id];
        if (!copy) return;
        copy.taken = at;
        const record = (Object.hasOwn(folders, copy.seat) && folders[copy.seat]) || none();
        folders[copy.seat] = { ...record, taken: [...(record.taken ?? []), copy.name] };
      }, BACKGROUND_CONTEXT),
    dropCopy: (id: string) =>
      harness.commit(async (tx) => {
        const { copies } = await tx.doc(GuestFoldersDoc);
        if (copies) delete copies[id];
      }, BACKGROUND_CONTEXT),
  };
}

const toldBy = (place: PromiseSettledResult<unknown>, copy: Spot['copy'], cut: boolean) =>
  place.status === 'rejected' ? said(place.reason) : noteOf(copy, cut);

const moving = ({ seat, copy }: Spot, at: number): boolean =>
  copy !== undefined && !copy.stored && (copy.taken !== undefined || !liveSeat(seat, at));

const shownOnly = (raw: Raw | undefined): Row[] =>
  (raw?.changes ?? []).map(({ handle: _handle, seen: _seen, ...row }) => row);

function comparer({
  spots,
  records,
  why,
  busy,
  last,
  files,
  issue,
  now,
}: {
  spots: Spots;
  records: ReturnType<typeof recordsOf>;
  why(id: string): string | undefined;
  busy(seat: Spot['seat']): boolean;
  last(id: string): Raw | undefined;
  files: ReturnType<typeof remembering>;
  issue(seen: Seen): Promise<string>;
  now(): number;
}) {
  return async (
    { seat, copy }: Spot,
    own: readonly CopyRecord[],
    since: number
  ): Promise<Raw | null> => {
    const { id, label, agentId } = seat;
    const record = copy ?? (await records.of(id, BACKGROUND_CONTEXT));
    if ('emptied' in record) return null;
    const ended = endedAt(seat, now());
    const from = copy?.taken ?? ended;
    const base = {
      id: copy?.id ?? (await accountOf(id)).key,
      seat: { id, label, agentId, ended },
      path: copy?.path ?? null,
      into: copy?.path ?? null,
      ...(from === null ? {} : { until: untilOf(dueAt(from, since), record.noticed) }),
      ...(record.noticed === undefined ? {} : { leaving: true as const }),
    };
    if (copy && from === null && (unfinished(copy) || copy.updating))
      return { ...base, ...copyingOf(copy, why(copy.id)), changes: shownOnly(last(base.id)) };
    const held: Raw | null = moving({ seat, copy }, now())
      ? { ...base, state: 'kept', note: why(base.id) ?? KEEPING, changes: [] }
      : null;
    if (held && ended === null) return held;
    if (busy(seat)) return last(base.id) ?? { ...base, state: 'ready', note: BUSY, changes: [] };
    const failed = (note: string): Raw => ({ ...base, state: 'failed', note, changes: [] });
    const work = async (using: Context): Promise<Raw | null> => {
      const source = await spots.sourceOf({ seat, copy }, using);
      if (!source) return null;
      if ('why' in source) return failed(source.why);
      if (held) return held;
      if (copy && !(await isFolder(source))) return failed(COPY_GONE);
      const copied = await spots.known(copy);
      const settled = new Set(record.settled);
      const walk = walkOf(own, copied?.files.size);
      const parts = { key: base.id, source, settled, walk, base: copied, files, issue };
      const { place, to, cut, ...rows } = await steadily(
        () => spots.picked({ seat, copy }, using),
        (to) => rowsOf({ ...parts, to }, using.abortSignal)
      );
      const note = toldBy(place, copy, cut);
      return {
        ...base,
        into: copy?.path ?? to?.into ?? null,
        state: from === null ? stateOf(copy) : 'kept',
        ...(note === undefined ? {} : { note }),
        ...rows,
      };
    };
    return within(SCAN_MS, BACKGROUND_CONTEXT, work).catch((error: unknown) => failed(said(error)));
  };
}

type Listing = Omit<Parameters<typeof comparer>[0], 'files' | 'busy' | 'last'> & {
  options: Pick<GuestFoldersOptions, 'harness' | 'accounts' | 'reloadMs'>;
  show(raws: readonly Raw[]): void;
  serial: ReturnType<typeof queue>;
};

function lister({ options, show, serial, ...parts }: Listing) {
  const { harness, accounts } = options;
  const { spots, records, why } = parts;
  const files = remembering();
  let raws: readonly Raw[] = [];
  const last = (id: string) => raws.find((raw) => raw.id === id);
  const compared = comparer({ ...parts, files, last, busy: accounts.busy });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let opened: Promise<void> | undefined;
  let watch: WatchHandle<unknown> | undefined;
  const publish = (next: readonly Raw[]) => {
    raws = next;
    show(raws);
  };
  const scan = async () => {
    const seats = await spots.seatsNow(BACKGROUND_CONTEXT);
    const since = await records.since(BACKGROUND_CONTEXT);
    const all = await spots.copies();
    const next: Raw[] = [];
    files.turn();
    for (const seat of Object.values(seats).sort((a, b) => a.createdAt - b.createdAt)) {
      const own = all.filter((copy) => copy.seat === seat.id);
      for (const copy of [undefined, ...own]) {
        const raw = await compared({ seat, copy }, own, since);
        if (raw) next.push(raw);
      }
    }
    publish(next);
  };
  const rescan = () => scan().catch(() => undefined);
  const later = () => {
    if (!opened) return;
    clearTimeout(timer);
    timer = setTimeout(() => void serial(rescan), options.reloadMs ?? RELOAD_MS);
  };
  const progress = async (id: string) => {
    const copy = (await spots.copies()).find((one) => one.id === id);
    if (!copy || !(unfinished(copy) || copy.updating)) return later();
    publish(
      raws.map((raw) => {
        if (raw.id !== id || !raw.progress) return raw;
        const { note: _note, ...rest } = raw;
        return { ...rest, ...copyingOf(copy, why(id)) };
      })
    );
  };
  const off = accounts.onWork(later);
  const start = async () => {
    watch ??= await harness.watchDoc(GuestsDoc, BACKGROUND_CONTEXT);
    watch?.start(async () => later());
    await serial(scan);
  };
  const open = (): Promise<void> => {
    opened ??= start().catch((error: unknown) => {
      opened = undefined;
      throw error;
    });
    return opened;
  };
  return {
    rescan,
    later,
    compared,
    leaving: () => void open().then(later, () => undefined),
    changed: (id: string) => void serial(() => progress(id)).catch(() => undefined),
    open,
    close() {
      opened = undefined;
      off();
      clearTimeout(timer);
      void watch?.stop();
    },
  };
}

const plainly = (error: unknown): never => {
  throw new Refusal(said(error));
};

function locator(
  panel: Pick<ReturnType<typeof panelOf>, 'find'>,
  spots: Spots,
  records: Pick<ReturnType<typeof recordsOf>, 'copies'>,
  now: () => number
) {
  return async (id: string, context: Context) => {
    const shown = panel.find(id);
    const seat = seatIn(await spots.seatsNow(context), shown?.folder.seat.id ?? null);
    if (!shown || !seat) throw new Refusal(GONE);
    const copy = (await records.copies(context)).find((one) => one.id === id);
    if (moving({ seat, copy }, now())) throw new Refusal(KEEPING);
    return { seat, copy, rows: shown.rows };
  };
}

function unhindered({ seat, copy }: Spot, busy: (seat: Spot['seat']) => boolean): void {
  if (copy?.updating) throw new Refusal(UPDATING);
  if (busy(seat)) throw new Refusal(`${BUSY} Try again in a moment.`);
}

function together(wanted: readonly Seen[]): void {
  if (wanted.length > 1 && wanted.some(({ alone }) => alone)) throw new Refusal(ALONE);
  if (new Set(wanted.map(({ gone = false }) => gone)).size > 1) throw new Refusal(MIXED);
}

type OfCopies = Pick<PreviewsOptions, 'floor' | 'free'> & {
  accounts: GuestFoldersOptions['accounts'];
  located(id: string, context: Context): Promise<Spot>;
  find: ReturnType<typeof previews>['find'];
  seen: Pick<ReturnType<typeof previews>, 'offered' | 'preview'>;
  spots: Pick<Spots, 'known' | 'picked' | 'originFor'>;
  plans: ReturnType<typeof planStore>;
  records: Pick<ReturnType<typeof recordsOf>, 'changeCopy' | 'takeBack'>;
  serial: ReturnType<typeof queue>;
  now(): number;
  add: ReturnType<typeof adder>;
  why(id: string): string | undefined;
  begin(): Promise<void>;
};

function ofCopies({
  accounts,
  located,
  find,
  seen,
  spots,
  plans,
  records,
  floor,
  free,
  serial,
  now,
  add,
  why,
  begin,
}: OfCopies): Pick<
  GuestFolders,
  'offered' | 'preview' | 'previewUpdate' | 'add' | 'takeBack' | 'update'
> {
  return {
    offered: (agentId, context) => seen.offered(String(agentId), context).catch(plainly),
    preview: (agentId, path, context) => seen.preview(String(agentId), String(path), context),
    add: (seat, folder, context) =>
      serial(async () => {
        await add(String(seat), folder, context);
        await begin();
      }).catch(plainly),
    takeBack: (id, context) =>
      serial(async () => {
        const { seat, copy } = await located(id, context);
        if (!copy) throw new Refusal(GONE);
        if (copy.taken !== undefined || !liveSeat(seat, now())) throw new Refusal(BACK);
        if (copy.updating && why(id) === undefined) throw new Refusal(UPDATING);
        await records.takeBack(id, now());
        await begin();
      }).catch(plainly),
    previewUpdate: async (id, context) => {
      const { seat, copy } = await located(id, context).catch(plainly);
      const base = copy && (await spots.known(copy).catch(plainly));
      if (!copy || !base) throw new Refusal(GONE);
      const origin = () => spots.originFor({ seat, copy }, context, true);
      const taken = new Set(copy.settled);
      return seen.preview(seat.agentId, copy.path, context, { copy: id, base, taken, origin });
    },
    update: (id, folder, context) =>
      serial(async () => {
        const { seat, copy } = await located(id, context);
        const { done, total, failed, taken, updating } = copy ?? {};
        if (!copy || done !== total || (failed ?? taken ?? updating) !== undefined)
          throw new Refusal(NOT_NOW);
        if (!liveSeat(seat, now())) throw new Refusal(BACK);
        const base = (await spots.known(copy)) as Base;
        await spots.picked({ seat, copy }, context, true);
        const using = { find, accounts, plans, floor, free };
        const files = await planUpdate({ seat, copy, base }, folder, using, context);
        await records.changeCopy(id, (kept) => {
          kept.updating = { done: 0, total: files };
        });
        await begin();
      }).catch(plainly),
  };
}

function toldOf(
  copies: Spots['copies'],
  { changeCopy, change, of }: Pick<ReturnType<typeof recordsOf>, 'changeCopy' | 'change' | 'of'>
): Described {
  return {
    async copies(seat, home) {
      const given = (await copies()).filter((copy) => copy.seat === seat.id);
      const there = given.filter(
        ({ failed, taken }) => failed === undefined && taken === undefined
      );
      for (const { id, renewed } of there)
        if (renewed)
          await changeCopy(id, (copy) => {
            delete copy.renewed;
          });
      return copiesText(there, home);
    },
    taken: async (seat) => (await of(seat.id, BACKGROUND_CONTEXT)).taken ?? [],
    told: (seat, names) =>
      change(seat.id, (record) => {
        const left = (record.taken ?? []).filter((name) => !names.includes(name));
        if (left.length) record.taken = left;
        else delete record.taken;
      }),
  };
}

const settler =
  (
    { changeCopy, change }: Pick<ReturnType<typeof recordsOf>, 'changeCopy' | 'change'>,
    rescan: () => Promise<void>
  ) =>
  async (
    { seat, copy }: Spot,
    items: readonly { path: string; settle(): Promise<string[]> }[]
  ): Promise<Outcome> => {
    const failed: Outcome['failed'] = [];
    const done: string[] = [];
    for (const { path, settle } of items)
      await settle().then(
        (settled) => done.push(...settled),
        (error: unknown) => failed.push({ path, why: said(error) })
      );
    const settle = ({ settled }: { settled: string[] }) => void settled.push(...done);
    if (done.length) await (copy ? changeCopy(copy.id, settle) : change(seat.id, settle));
    await rescan();
    return { failed };
  };

export async function createGuestFolders(options: GuestFoldersOptions): Promise<GuestFolders> {
  const { harness, accounts, floor, free, agents, root, retryMs } = options;
  const now = options.now ?? Date.now;
  await harness.commit(async (tx) => {
    (await tx.doc(GuestFoldersDoc)).since ??= now();
  }, BACKGROUND_CONTEXT);
  const panel = panelOf(floor);
  const { find, issue } = handles();
  const serial = queue();
  const owner = ownerSide(options);
  const records = recordsOf(harness);
  const plans = planStore(root);
  const seen = previews({ owner, around: accounts.around, floor, free });

  const recogniser = recognising({
    owner,
    accounts,
    plans,
    change: records.changeCopy,
    checked: () => list.later(),
    now,
  });
  const spots = spotsOf({ harness, accounts, owner, records, plans, recogniser, now });
  const { seated, copies } = spots;

  const list = lister({
    options,
    show: panel.set,
    serial,
    spots,
    records,
    why: (id) => copier.why(id),
    issue,
    now,
  });
  const copier = copying({
    owner,
    accounts,
    agents,
    floor,
    plans,
    copies,
    recogniser,
    change: records.changeCopy,
    drop: records.dropCopy,
    root,
    seated,
    free,
    settled: () => serial(async () => undefined),
    changed: list.changed,
    ...(retryMs === undefined ? {} : { retryMs }),
  });
  const add = adder({
    find: seen.find,
    accounts,
    plans,
    copies: records.copies,
    record: records.addCopy,
    seated,
    floor,
    free,
  });
  accounts.describe(toldOf(copies, records));

  const viewer = looking({ spots, owner, locked: panel.locked, busy: accounts.busy, issue });
  const located = locator(panel, spots, records, now);
  const settling = settler(records, list.rescan);

  copier.begin();
  const expiry = expiring({
    accounts,
    records,
    spots,
    plans,
    root,
    compared: list.compared,
    serial,
    leaving: list.leaving,
    now,
  });

  return {
    state: panel.state,
    sharing: createState<GuestSharing>({ shares: true }),
    open: () => list.open().catch(plainly),
    place: (id, into, context) =>
      serial(async () => {
        const { seat, copy } = await located(id, context);
        if (copy) throw new Refusal(A_COPY);
        const to = await owner.place(String(into), seat, await accounts.around(context));
        await records.change(seat.id, (record) => {
          record.into = to.into;
          record.source = to.source;
        });
        await list.rescan();
      }).catch(plainly),
    look: (id, path, context) =>
      within(FILE_MS, context, async (using) => {
        const { rows, ...spot } = await located(id, using);
        unhindered(spot, accounts.busy);
        const row = rows.get(path);
        if (!row) throw new Refusal(GONE);
        return viewer.look(spot, id, row, using);
      }).catch(plainly),
    accept: (id, items, context) =>
      serial(async () => {
        const { rows: _rows, ...spot } = await located(id, context);
        unhindered(spot, accounts.busy);
        const wanted = items.map(({ path, handle }) => ({ path, seen: find(handle) }));
        together(wanted.flatMap(({ seen }) => seen ?? []));
        const into = await spots.intoOf(spot, context);
        const origin = await spots.originFor(spot, context, true);
        const around = await accounts.around(context);
        const take = async (seen: Seen | undefined, using: Context) => {
          if (seen?.folder !== id) throw new Refusal(GONE);
          return viewer.take(
            spot,
            { seen, into, origin, around },
            () => accounts.around(using),
            using
          );
        };
        return settling(
          spot,
          wanted.map(({ path, seen }) => ({
            path,
            settle: () => within(FILE_MS, context, (using) => take(seen, using)),
          }))
        );
      }).catch(plainly),
    discard: (id, items, context) =>
      serial(async () => {
        const { rows, ...spot } = await located(id, context);
        return settling(
          spot,
          items.map(({ path, version }) => ({
            path,
            async settle() {
              if (rows.get(path)?.version !== version) throw new Refusal(GONE);
              return [version];
            },
          }))
        );
      }).catch(plainly),
    ...ofCopies({
      accounts,
      located,
      find: seen.find,
      seen,
      spots,
      plans,
      records,
      floor,
      free,
      serial,
      now,
      add,
      why: copier.why,
      async begin() {
        copier.begin();
        await list.rescan();
      },
    }),
    close() {
      expiry.close();
      list.close();
      copier.close();
      panel.close();
    },
  };
}
