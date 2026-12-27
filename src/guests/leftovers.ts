import type { Context } from '@earendil-works/chord/context';
import { defineDoc, type Harness } from '@earendil-works/pi-durable';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { identified, tagOf } from '../approvals/attributed.ts';
import { boundedDeltas } from '../checkpoints.ts';
import { FileTrustDoc } from '../files/doc.ts';
import { PASS, ROLE } from '../gelatiere/index.ts';
import type { KernelClient } from '../kernel/client.ts';
import { shortCommand } from '../kernel/jobs.ts';
import { accountsOf, agentUids } from '../kernel/presence.ts';
import { TAINT_TAG, tagsOf } from '../kernel/sightings.ts';
import { LicksHostDoc } from '../licks/boot.ts';
import {
  type ListedJob,
  listedJobs,
  SYSTEM_TABLE,
  sendCommand,
  settingsIn,
  TABLES,
  turnedOff,
  writeTable,
} from '../licks/crontab.ts';
import type { LickTarget } from '../licks/lick.ts';
import { type Floor, Projection } from '../secrets/projection.ts';
import { scrubValues } from '../secrets/scrub.ts';
import { createState, type State } from '../state.ts';
import { isGuest } from './account.ts';
import { type Program, START_MS, stopPrograms, within } from './clean-up.ts';
import { GuestsDoc } from './seats.ts';
import { TaintTagDoc } from './tags.ts';

export type LeftoverJob = { where: string; line: string };

export type Leftovers = {
  at: number;
  programs: string[];
  off: LeftoverJob[];
  unknown: LeftoverJob[];
  refused?: LeftoverJob[];
  reload?: true;
};

type Found = Omit<Leftovers, 'reload'> & { boot?: string };

export const LeftoversDoc = defineDoc<{ by?: string; found?: Found }>({
  kind: 'slicc.guest-leftovers',
  checkpointWhen: boundedDeltas,
  version: 1,
  scope: 'session',
  initial: () => ({}),
});

export interface LeftoversOptions {
  harness: Pick<Harness, 'snapshot' | 'commit'>;
  client: Pick<KernelClient, 'ps' | 'kill' | 'fs'>;
  env: ExecutionEnv;
  version: string;
  boot: string | null;
  now?: () => number;
}

const TAGS = '/var/spool/cron/tags';
const EXPORTED = /^export (?:\w+='[^']*'\s?)+;\s*/;

type Tags = Record<string, Record<string, { tags?: string[] }>>;

const marked = (tags: readonly string[]): boolean => tags.some((tag) => tag.startsWith(TAINT_TAG));

const known = (tags: readonly string[]): boolean => identified({ stamp: { tags } });

function commandOf({ argv = [] }: Program): string {
  const [name = '', ...args] = argv;
  const script = args[0] === '-c' ? (args[1] ?? '').replace(EXPORTED, '') : undefined;
  return shortCommand(script || [name.split('/').at(-1), ...args].join(' '));
}

async function missing<T>(reading: Promise<T>, instead: T): Promise<T> {
  return reading.catch((error: { code?: unknown }) => {
    if (error.code === 'ENOENT') return instead;
    throw error;
  });
}

async function everGuests(harness: LeftoversOptions['harness'], context: Context) {
  const { seats = {} } = (await harness.snapshot(GuestsDoc, context)) ?? {};
  const { tags = {} } = (await harness.snapshot(TaintTagDoc, context)) ?? {};
  const { guests } = (await harness.snapshot(FileTrustDoc, context)) ?? {};
  return guests !== undefined || Object.keys({ ...seats, ...tags }).length > 0;
}

const shownJobs = (jobs: readonly ListedJob[]): LeftoverJob[] =>
  jobs.map(({ user, schedule, command }) => ({
    where: user,
    line: `${schedule} ${shortCommand(command)}`,
  }));

const ours = ({ id, command }: ListedJob): boolean => {
  const target = /^agent send (scoop:\S+) /.exec(command)?.[1] as LickTarget | undefined;
  return id === ROLE && target !== undefined && command === sendCommand(target, PASS);
};

type Note = (found: Partial<Found>) => Promise<unknown>;

const REFUSED = new Set<unknown>(['EACCES', 'EPERM']);

async function systemTable({ fs }: LeftoversOptions['client'], note: Note, context: Context) {
  const table = await missing(fs.readText(SYSTEM_TABLE), '');
  const jobs = listedJobs(table, SYSTEM_TABLE, null);
  const lines = jobs.map(({ user, schedule, command }) => ({
    where: SYSTEM_TABLE,
    line: `${schedule} ${user} ${shortCommand(command)}`,
  }));
  context.abortSignal?.throwIfAborted();
  const refused =
    jobs.length > 0 &&
    (await fs.writeFile(SYSTEM_TABLE, turnedOff(table, jobs)).then(
      () => false,
      (error: { code?: unknown }) => {
        if (REFUSED.has(error.code)) return true;
        throw error;
      }
    ));
  await note(refused ? { refused: lines } : { off: lines, refused: [] });
}

async function userTable(
  { client, env }: LeftoversOptions,
  user: string,
  tags: Tags,
  note: Note,
  context: Context
) {
  const path = `${TABLES}/${user}`;
  const table = await client.fs.readText(path);
  const jobs = listedJobs(table, path, user);
  const marks = (job: ListedJob) => tags[path]?.[job.id]?.tags ?? [];
  const guests = jobs.filter((job) => marked(marks(job)));
  const unknown = jobs.filter((job) => !guests.includes(job) && !known(marks(job)));
  const settings = unknown.length === jobs.length ? settingsIn(table) : [];
  if (guests.length) {
    context.abortSignal?.throwIfAborted();
    const ran = await writeTable(env, user, turnedOff(table, guests), context);
    if (ran.code !== 0) throw new Error(`crontab -u ${user}: ${ran.err.trim()}`);
  }
  await note({
    off: shownJobs(guests),
    unknown: [
      ...settings.map((line) => ({ where: user, line: shortCommand(line) })),
      ...shownJobs(unknown.filter((job) => !ours(job))),
    ],
  });
}

async function tables(options: LeftoversOptions, note: Note, context: Context) {
  const { fs } = options.client;
  const failed: unknown[] = [];
  const apart = async (work: () => Promise<unknown>) => {
    context.abortSignal?.throwIfAborted();
    await work().catch((error: unknown) => failed.push(error));
  };
  await apart(() => systemTable(options.client, note, context));
  await apart(async () => {
    const tags = JSON.parse(await missing(fs.readText(TAGS), '{}')) as Tags;
    const names = await missing(fs.readdir(TABLES), []);
    for (const user of names.filter((name) => !name.startsWith('.') && !isGuest(name)))
      await apart(() => userTable(options, user, tags, note, context));
  });
  if (failed.length) throw new Error(failed.map((error) => (error as Error).message).join('; '));
}

async function programs({ client }: LeftoversOptions, fresh: boolean, context: Context) {
  const agents = agentUids(await accountsOf(client));
  const ofAgent = (row: Program) =>
    agents.has(row.uid as number) ||
    tagsOf(row).some((tag) => /^(?:cone|scoop):/.test(String(tagOf(tag)?.agentId)));
  const leftover = (row: Program) => {
    const tags = tagsOf(row);
    return marked(tags) || (!fresh && !known(tags) && ofAgent(row));
  };
  const ended = await stopPrograms(client, leftover, context);
  const rows = fresh ? [] : ((await client.ps?.()) ?? []);
  const others = rows.some((row) => row.uid === 0 && row.pid > 1 && !tagsOf(row).length);
  return { ended: ended.map(commandOf), others };
}

const joined = <T>(before: readonly T[], more: readonly T[]): T[] => [
  ...new Map([...before, ...more].map((one) => [JSON.stringify(one), one])).values(),
];

async function clear(options: LeftoversOptions, context: Context): Promise<void> {
  const { harness, version, boot, now = Date.now } = options;
  const { by } = (await harness.snapshot(LeftoversDoc, context)) ?? {};
  const host = await harness.snapshot(LicksHostDoc, context);
  const before = host?.agent ?? by;
  const due = (by === undefined || before !== by) && (await everGuests(harness, context));
  if (!due && by === version) return;
  const note = (found: Partial<Found>, done = false) => {
    context.abortSignal?.throwIfAborted();
    return harness.commit(async (tx) => {
      const doc = await tx.doc(LeftoversDoc);
      if (done) doc.by = version;
      const { programs: ran = [], off = [], unknown = [], refused, boot: reload } = found;
      const old = doc.found;
      const still = refused ?? old?.refused ?? [];
      const same = JSON.stringify(still) === JSON.stringify(old?.refused ?? []);
      if (![ran, off, unknown].some((list) => list.length) && !reload && same) return;
      doc.found = {
        at: now(),
        programs: joined(old?.programs ?? [], ran),
        off: joined(old?.off ?? [], off),
        unknown: joined(old?.unknown ?? [], unknown),
        ...(still.length ? { refused: still } : {}),
        ...(reload ? { boot: reload } : {}),
      };
    }, context);
  };
  if (!due) {
    await note({}, true);
    return;
  }
  const fresh = boot !== null && host?.boot != null && host.boot !== boot;
  const [jobs] = await Promise.allSettled([tables(options, note, context)]);
  const { ended, others } = await programs(options, fresh, context);
  const done = jobs.status === 'fulfilled';
  await note({ programs: ended, ...(others && boot ? { boot } : {}) }, done);
  if (!done) throw jobs.reason;
}

export const clearLeftovers = (options: LeftoversOptions, context: Context): Promise<void> =>
  within(START_MS, context, (using) => clear(options, using));

export async function leftoversShown(
  harness: Pick<Harness, 'snapshot'>,
  floor: Floor | undefined,
  boot: string | null,
  context: Context
): Promise<State<{ found: Leftovers | null }>> {
  const shown = createState<{ found: Leftovers | null }>({ found: null });
  const { found } = (await harness.snapshot(LeftoversDoc, context)) ?? {};
  if (!found) return shown;
  const { boot: before, ...rest } = found;
  const reload = before !== undefined && before === boot;
  const raw: Leftovers = { ...rest, ...(reload ? { reload } : {}) };
  new Projection<Leftovers, Leftovers>(
    floor,
    (value, signal) => scrubValues(value, { signal }),
    (value) => shown.replace(context, { found: value })
  ).set(raw);
  return shown;
}
