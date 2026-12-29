import { BACKGROUND_CONTEXT, type Context, withCancel } from '@earendil-works/chord/context';
import type { Agents } from '../agents.ts';
import type { KernelFs } from '../kernel/client.ts';
import type { VaultState } from '../secrets/vault.ts';
import type { State } from '../state.ts';
import type { GuestAccounts } from './accounts.ts';
import { carried, finish, folders, fullNote, isFull, type Pair, started } from './carrying.ts';
import { chunked } from './checking.ts';
import { within } from './clean-up.ts';
import { takeScript } from './closing.ts';
import { each, landing } from './compare.ts';
import { type CopyRecord, GONE, LOST, Refusal, said } from './folder-types.ts';
import type { OwnerSide } from './into.ts';
import { type KeepingOptions, keep } from './keeping.ts';
import { type Origin, Relinked, stillLinked } from './links.ts';
import { folded } from './names.ts';
import type { Opened } from './opening.ts';
import { type Approved, nextOf, type Plan, type Plans, takenOf } from './plans.ts';
import { freeSpace, unlocked } from './previews.ts';
import type { Recogniser } from './recognising.ts';
import { renewing } from './renewing.ts';
import type { Base } from './rows.ts';
import type { SeatRecord } from './seats.ts';
import { HALFWAY, originOf } from './spots.ts';

const STEP_MS = 5 * 60_000;
const UPDATE_MS = 30 * 60_000;
const RETRY_MS = 30_000;
const MISSED = 500;

const TURNED = `More than ${MISSED} files changed after the preview, so copying stopped.`;
const FULL = {
  guest: 'Take back another copy of this guest, or take this one back and share a smaller folder.',
  browser: 'Make room in it, then take this copy back and share the folder again.',
};

export interface CopyingOptions {
  owner: Pick<OwnerSide, 'picked'>;
  accounts: Pick<
    GuestAccounts,
    'files' | 'around' | 'onWork' | 'aside' | 'inside' | 'kept' | 'quiet' | 'rooted'
  >;
  root: KeepingOptions['root'];
  agents: Pick<Agents, 'state' | 'onChange'>;
  floor?: State<VaultState> | undefined;
  plans: Pick<Plans, 'read' | 'write' | 'forget'>;
  copies(): Promise<CopyRecord[]>;
  recogniser: Recogniser;
  change(id: string, change: (copy: CopyRecord) => void): Promise<void>;
  drop(id: string): Promise<void>;
  free?: KeepingOptions['free'];
  seated(id: string): Promise<SeatRecord | undefined>;
  settled(): Promise<void>;
  changed(id: string): void;
  retryMs?: number;
}

const there = (fs: Pick<KernelFs, 'lstat'>, path: string): Promise<boolean> =>
  fs.lstat(path).then(
    () => true,
    () => false
  );

async function putFiles(
  files: readonly Approved[],
  pair: Pair,
  open: () => void,
  context: Context
): Promise<string[]> {
  const { root } = pair;
  const { fs } = pair.to;
  const free = landing(fs, root);
  const wanted: Approved[] = [];
  await each(files, async (file) => {
    if ((await free(file.path)) === 'free') wanted.push(file);
  });
  const { ready, missed } = await carried(wanted, pair, open, context);
  await folders(
    pair,
    ready.map(({ path }) => path)
  );
  const now = landing(fs, root);
  const alike = Map.groupBy(ready, ({ path }) => folded(path));
  await each([...alike.values()], async (same) => {
    for (const { path, made } of same) {
      const end = `${root}/${path}`;
      const taken = (await now(path)) !== 'free' || (await there(fs, end));
      await (taken ? fs.rm(made, { force: true }) : fs.rename(made, end));
    }
  });
  return missed;
}

export const unfinished = ({ done, total, failed, taken }: CopyRecord): boolean =>
  failed === undefined && taken === undefined && done < total;

async function taking(
  accounts: Pick<GuestAccounts, 'files' | 'kept' | 'rooted'>,
  copy: CopyRecord,
  { live, cancelled }: { live: SeatRecord | undefined; cancelled: SeatRecord | undefined },
  context: Context
): Promise<Opened | null> {
  const seat = { id: copy.seat };
  const from = cancelled
    ? await accounts.files(cancelled, context)
    : await (live ? accounts.rooted(seat) : accounts.kept(seat));
  if (from && 'why' in from) throw new Refusal(from.why);
  return from;
}

async function takenAt(
  copy: CopyRecord,
  { home }: Opened,
  root: KeepingOptions['root'],
  live: boolean,
  context: Context
): Promise<string> {
  const from = `${home}/${copy.name}`;
  const to = takenOf(copy.id);
  if (live || (await there(root.fs, to))) await root.run(takeScript(from, to), context);
  return (await there(root.fs, to)) ? to : from;
}

export function copying(options: CopyingOptions) {
  const { owner, accounts, agents, floor, plans, copies, change, seated, changed } = options;
  const waiting = new Map<string, string>();
  const open = unlocked(floor);
  const { context: life, cancel } = withCancel(BACKGROUND_CONTEXT);
  let left = true;
  let busy = false;
  let again = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const closed = () => life.abortSignal?.aborted === true;

  const between = async (
    copy: CopyRecord,
    seat: SeatRecord,
    to: Opened,
    files: Base['files'],
    context: Context
  ): Promise<Pair> => {
    const { path, name } = copy;
    const { recognise, moved } = options.recogniser;
    const now = await recognise(copy, seat, true);
    const origin = { ...originOf(now, files), moved: moved(now, files, true) };
    const linked = async (known: Origin) =>
      owner.picked(path, seat, await accounts.around(context), known);
    const from = await linked({ ...origin, files: [] });
    await from.client.fs.readdir(from.into);
    const sure = async () => void (await linked(origin));
    const still = async () => stillLinked(path, origin, (await accounts.around(context)).mounts);
    return { from, to, root: `${to.home}/${name}`, halfway: `${to.home}/${HALFWAY}`, sure, still };
  };
  const step = async (copy: CopyRecord, seat: SeatRecord, plan: Plan, context: Context) => {
    open();
    const to = await accounts.files(seat, context, true);
    if (!to || 'why' in to || to.kept) throw new Refusal(to && 'why' in to ? to.why : GONE);
    const all = new Map(plan.files.map((file) => [file.path, file]));
    const rest = plan.files.slice(copy.done);
    const [files = []] = chunked(rest);
    const work = async () => {
      const pair = await between(copy, seat, to, all, context);
      const missed = files.length ? await putFiles(files, pair, open, context) : [];
      const done = copy.done + files.length;
      const last = done >= plan.files.length;
      if (last) await finish(plan.links, pair, context);
      await change(copy.id, (kept) => {
        kept.done = last ? kept.total : done;
        kept.missed.push(...missed);
        if (kept.missed.length > MISSED) kept.failed = TURNED;
      });
    };
    await work().catch(async (error: unknown) => {
      const why = isFull(error) ? fullNote(error, rest, 'copying', FULL) : undefined;
      if (why === undefined && !(error instanceof Relinked)) throw error;
      await started(to.client, ['rm', '-rf', '--', `${to.home}/${HALFWAY}`], context);
      await change(copy.id, (kept) => {
        kept.failed = why ?? said(error);
      });
    });
  };
  const seatOf = async (copy: CopyRecord) => {
    const seat = unfinished(copy) ? await seated(copy.seat) : undefined;
    return closed() ? undefined : seat;
  };
  const fill = async (id: string): Promise<void> => {
    for (;;) {
      const copy = (await copies()).find((one) => one.id === id);
      const seat = copy && (await seatOf(copy));
      if (!copy || !seat || !agents.state().cones[seat.agentId]) return;
      const plan = await plans.read(id);
      if (plan) await within(STEP_MS, life, (using) => step(copy, seat, plan, using));
      else
        await change(id, (kept) => {
          kept.failed = LOST;
        });
      waiting.delete(id);
      changed(id);
    }
  };
  const { renew, stop } = renewing({ accounts, plans, between, open, change, changed });
  const update = async (copy: CopyRecord, seat: SeatRecord): Promise<void> => {
    if (!agents.state().cones[seat.agentId]) return;
    open();
    await accounts.aside(seat, () => within(UPDATE_MS, life, (using) => renew(copy, seat, using)));
    await plans.forget(nextOf(copy.id), life);
    waiting.delete(copy.id);
    changed(copy.id);
  };
  const settle = async (copy: CopyRecord, live: SeatRecord | undefined): Promise<void> => {
    const seat = { id: copy.seat };
    const cancelled = live && copy.done < copy.total ? live : undefined;
    await options.settled();
    const work = async () => {
      const from = await taking(accounts, copy, { live, cancelled }, life);
      const { root, free = freeSpace } = options;
      const given = { plans, root, start: started, free };
      const any = await within(STEP_MS, life, async (using) => {
        if (!from) return false;
        const at = await takenAt(copy, from, root, live !== undefined && !cancelled, using);
        if (copy.updating) await stop(copy, { to: from, root: at }, {}, using);
        const now = (await copies()).find(({ id }) => id === copy.id) ?? copy;
        return keep(now, from, at, given, using);
      });
      if (any) {
        await plans.forget(nextOf(copy.id), life);
        return change(copy.id, (kept) => {
          kept.stored = true;
        });
      }
      await plans.forget(copy.id, life);
      await options.drop(copy.id);
    };
    if (cancelled) await work();
    else if (live) await accounts.aside(seat, work);
    else if (await accounts.quiet(seat)) await work();
    waiting.delete(copy.id);
    changed(copy.id);
  };
  const jobOf = (copy: CopyRecord, seat: SeatRecord | undefined) => {
    if (copy.taken !== undefined || !seat) return () => settle(copy, seat);
    if (copy.updating) return () => update(copy, seat);
    return unfinished(copy) ? () => fill(copy.id) : undefined;
  };
  const later = () => {
    clearTimeout(timer);
    left = true;
    if (!closed()) timer = setTimeout(kick, options.retryMs ?? RETRY_MS);
  };
  const run = async () => {
    do {
      again = false;
      left = false;
      for (const copy of await copies()) {
        if (copy.stored) continue;
        left = true;
        const seat = await seated(copy.seat);
        const job = jobOf(copy, seat);
        if (closed() || !job) continue;
        await job().catch((error: unknown) => {
          waiting.set(copy.id, said(error));
          changed(copy.id);
          later();
        });
      }
    } while (again && !closed());
  };
  const kick = () => {
    if (closed() || !left) return;
    again = true;
    if (busy) return;
    busy = true;
    void run()
      .catch(later)
      .finally(() => {
        busy = false;
        if (again) kick();
      });
  };
  const offs = [accounts.onWork(kick), agents.onChange(kick), floor?.subscribe(kick)];
  return {
    why: (id: string): string | undefined => waiting.get(id),
    begin() {
      left = true;
      kick();
    },
    close() {
      cancel(new Error('the agent closed'));
      clearTimeout(timer);
      for (const off of offs) off?.();
    },
  };
}
