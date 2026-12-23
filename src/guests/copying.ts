import { BACKGROUND_CONTEXT, type Context, withCancel } from '@earendil-works/chord/context';
import type { Agents } from '../agents.ts';
import { PATH } from '../changes/repo.ts';
import { shaOf } from '../files/digest.ts';
import type { KernelClient, KernelFs } from '../kernel/client.ts';
import { quote, SliccKernelEnv } from '../kernel/env.ts';
import type { TaggedExecOptions } from '../kernel/exec.ts';
import { dirname } from '../kernel/paths.ts';
import type { VaultState } from '../secrets/vault.ts';
import type { State } from '../state.ts';
import { chunked, vaultFinds } from './checking.ts';
import { within } from './clean-up.ts';
import { codeOf, each, landing } from './compare.ts';
import { type CopyRecord, GONE, Refusal, said } from './folder-types.ts';
import type { OwnerSide, Target } from './into.ts';
import { folded } from './names.ts';
import type { Opened, Opening } from './opening.ts';
import { type OwnersFiles, ownersFiles } from './owners.ts';
import type { Approved, Plan, Plans } from './plans.ts';
import { unlocked } from './previews.ts';
import type { SeatRecord } from './seats.ts';
import { cleanTag } from './tags.ts';

const STEP_MS = 5 * 60_000;
const RETRY_MS = 30_000;
const LINKS_AT_ONCE = 200;
const MISSED = 500;
export const HALFWAY = '.slicc-copying';

export const LOST = "SLICC can't read its list of this copy any more.";
const TURNED = `More than ${MISSED} files changed after the preview, so copying stopped.`;
const UNLINKED = "The folder isn't linked right now. Copying goes on once it is.";

const NOT_THERE = new Set<unknown>(['ENOENT', 'ENOTDIR', 'EACCES', 'EISDIR', 'ELOOP']);

type Pair = { from: Target; to: Opened; root: string; halfway: string };

export interface CopyingOptions {
  owner: Pick<OwnerSide, 'picked'>;
  accounts: Pick<Opening, 'files' | 'around' | 'onWork'>;
  agents: Pick<Agents, 'state' | 'onChange'>;
  floor?: State<VaultState> | undefined;
  plans: Pick<Plans, 'read'>;
  copies(): Promise<CopyRecord[]>;
  change(id: string, change: (copy: CopyRecord) => void): Promise<void>;
  seated(id: string): Promise<SeatRecord | undefined>;
  changed(id: string): void;
  retryMs?: number;
}

async function unchanged(files: OwnersFiles, { path, sha }: Approved): Promise<Uint8Array | null> {
  try {
    const bytes = await files.read(path);
    return bytes && (await shaOf(bytes)) === sha ? bytes : null;
  } catch (error) {
    if (NOT_THERE.has(codeOf(error))) return null;
    throw error;
  }
}

async function started(client: KernelClient, argv: string[], context: Context): Promise<void> {
  const env = new SliccKernelEnv(client, { cwd: '/' });
  const options: TaggedExecOptions = { env: { PATH }, tag: cleanTag() };
  const ran = await env.exec(argv, options, context);
  if (!ran.ok) throw ran.error;
  if (ran.value.exitCode !== 0) throw new Error(`${argv[0]} exited with ${ran.value.exitCode}`);
}

const there = (fs: KernelFs, path: string): Promise<boolean> =>
  fs.lstat(path).then(
    () => true,
    () => false
  );

async function putFiles(
  files: readonly Approved[],
  { from, to, root, halfway }: Pair,
  open: () => void,
  context: Context
): Promise<string[]> {
  const { fs, client } = to;
  const missed: string[] = [];
  const read: (Approved & { bytes: Uint8Array; made: string })[] = [];
  const free = landing(fs, root);
  const theirs = ownersFiles(from.client.fs, from.into);
  await each([...files.entries()], async ([at, file]) => {
    if ((await free(file.path)) !== 'free') return;
    const bytes = await unchanged(theirs, file);
    if (bytes) read.push({ ...file, bytes, made: `${halfway}/${at}` });
    else missed.push(file.path);
  });
  open();
  const held = await vaultFinds(read, context.abortSignal);
  open();
  const ready = read.filter(({ path, secret }, at) => {
    if (held[at] && !secret) missed.push(path);
    return secret || !held[at];
  });
  context.abortSignal?.throwIfAborted();
  await fs.mkdir(halfway);
  await each(ready, ({ made, bytes }) => fs.writeFile(made, bytes));
  const programs = ready.filter(({ executable }) => executable).map(({ made }) => made);
  if (programs.length) await started(client, ['chmod', '700', '--', ...programs], context);
  for (const dir of new Set(ready.map(({ path }) => dirname(`${root}/${path}`))))
    await fs.mkdir(dir);
  const now = landing(fs, root);
  const alike = Map.groupBy(ready, ({ path }) => folded(path));
  await each([...alike.values()], async (same) => {
    for (const { path, made } of same) {
      const end = `${root}/${path}`;
      const taken = (await now(path)) !== 'free' || (await there(fs, end));
      await (taken ? fs.rm(made, { force: true }) : fs.rename(made, end));
    }
  });
  return missed.sort();
}

async function finish({ links }: Plan, { to, root, halfway }: Pair, context: Context) {
  await to.fs.mkdir(root);
  const lines = links.map(({ path, target }) => {
    const [at, dir] = [`./${path}`, dirname(`./${path}`)].map(quote);
    return `mkdir -p -- ${dir} && { [ -e ${at} ] || [ -L ${at} ] || ln -s -- ${quote(target)} ${at}; }`;
  });
  for (let at = 0; at < lines.length; at += LINKS_AT_ONCE) {
    const some = lines.slice(at, at + LINKS_AT_ONCE).join('\n');
    await started(
      to.client,
      ['bash', '-c', `cd -- ${quote(root)} || exit\n${some}\ntrue`],
      context
    );
  }
  await started(to.client, ['rm', '-rf', '--', halfway], context);
}

export const unfinished = ({ done, total, failed }: CopyRecord): boolean =>
  failed === undefined && done < total;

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
    { path, name, mounted }: CopyRecord,
    seat: SeatRecord,
    context: Context
  ): Promise<Pair> => {
    const to = await accounts.files(seat, context, true);
    if (!to || 'why' in to || to.kept) throw new Refusal(to && 'why' in to ? to.why : GONE);
    const from = await owner.picked(path, seat, await accounts.around(context));
    if (from.mounted !== mounted) throw new Refusal(UNLINKED);
    await from.client.fs.readdir(from.into);
    return { from, to, root: `${to.home}/${name}`, halfway: `${to.home}/${HALFWAY}` };
  };
  const step = async (copy: CopyRecord, seat: SeatRecord, plan: Plan, context: Context) => {
    open();
    const pair = await between(copy, seat, context);
    const [files = []] = chunked(plan.files.slice(copy.done));
    const missed = files.length ? await putFiles(files, pair, open, context) : [];
    const done = copy.done + files.length;
    const last = done >= plan.files.length;
    if (last) await finish(plan, pair, context);
    await change(copy.id, (kept) => {
      kept.done = last ? kept.total : done;
      kept.missed.push(...missed);
      if (kept.missed.length > MISSED) kept.failed = TURNED;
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
        if (!(await seatOf(copy))) continue;
        left = true;
        await fill(copy.id).catch((error: unknown) => {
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
