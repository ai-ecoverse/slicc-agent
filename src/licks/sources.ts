import type { Context } from '@earendil-works/chord/context';
import type { Conversation, Harness, TaskId } from '@earendil-works/pi-durable';
import type { ExecutionEnv, FileWatcher } from '@earendil-works/pi-durable/env';
import type { Trust } from '../files/trust.ts';
import type { InheritedTaint } from '../guests/guard.ts';
import { idRefusal } from '../identities.ts';
import type { Activity } from '../kernel/activity.ts';
import type { Jobs } from '../kernel/jobs.ts';
import { CLEAN_TAG } from '../kernel/sightings.ts';
import { ROOT_USER } from '../layout.ts';
import { type Attachment, attachmentPart } from './attachment.ts';
import { type BootFacts, booting, LicksHostDoc } from './boot.ts';
import { type ConfigError, parseWebhook, type WebhookEntry } from './config.ts';
import {
  type CronJob,
  installJobs,
  type LegacyJob,
  legacyJobs,
  relickJobs,
  sendCommand,
} from './crontab.ts';
import { envelopeOf, headerOf } from './events.ts';
import { type ConfigFiles, configFiles, Watches } from './fswatch.ts';
import type { LickChannel, LickTarget } from './lick.ts';
import type { LickEvent, Licks } from './licks.ts';

export const SLICC_DIR = '.slicc';

export interface LickSourcesOptions {
  harness: Harness;
  root: Conversation;
  cone: () => Conversation;
  env: ExecutionEnv;
  home: string;
  trust: Pick<Trust, 'file' | 'writing' | 'during'>;
  licks: Licks;
  flushEvery?: number;
  activity?: Activity;
  jobs?: Jobs;
  dirs?: () => readonly LickDir[] | Promise<readonly LickDir[]>;
  cronUser?: (target: LickTarget, place: LickDir) => string | undefined;
  fetch?: typeof fetch;
}

export interface LickDir {
  dir: string;
  home: string;
  cone: string | null;
  env?: ExecutionEnv;
}

export function scopedTarget(target: LickTarget, cone: string | null): LickTarget {
  return cone && target === 'cone' ? (`cone:${cone}` as LickTarget) : target;
}

export function scopedName(name: string, cone: string | null): string {
  return cone ? `${cone}:${name}` : name;
}

function scoped<T extends { name: string; target: LickTarget }>(entry: T, cone: string | null): T {
  return { ...entry, name: scopedName(entry.name, cone), target: scopedTarget(entry.target, cone) };
}

export interface WebhookDelivery {
  id?: string;
  headers?: Record<string, string>;
  body: unknown;
  verified?: boolean;
  attachment?: Attachment;
  taints?: readonly InheritedTaint[];
}

export async function withAttachment(
  delivery: WebhookDelivery,
  fetcher: typeof fetch | undefined
): Promise<WebhookDelivery> {
  const { attachment, ...rest } = delivery;
  if (!attachment) return delivery;
  const part = await attachmentPart(attachment, fetcher);
  return { ...rest, body: [rest.body, part].filter(Boolean).join('\n\n') };
}

export interface LickSources {
  start(context: Context): Promise<void>;
  reconcile(context: Context): Promise<void>;
  boot(facts: BootFacts, context: Context): Promise<void>;
  webhook(name: string, delivery: WebhookDelivery, context: Context): Promise<boolean>;
  close(context: Context): Promise<void>;
}

export function hash(text: string): string {
  let value = 2166136261;
  for (let at = 0; at < text.length; at++) value = Math.imul(value ^ text.charCodeAt(at), 16777619);
  return (value >>> 0).toString(36);
}

export function shortPath(path: string, home: string): string {
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

export function configLick(
  error: ConfigError,
  home: string,
  cone: string | null = null
): LickEvent {
  const file = shortPath(error.file, home);
  const channel: LickChannel = error.file.includes('/watches/')
    ? 'fswatch'
    : error.file.includes('/webhooks/')
      ? 'webhook'
      : 'cron';
  const text = `${error.line ? `line ${error.line}: ` : ''}${error.error}`;
  return {
    channel,
    source: `config:${file}`,
    title: `Invalid ${file}`,
    text,
    body: error.file.endsWith('/crontab.migrated')
      ? "Its jobs in the kernel crontab still lack --lick=cron, so they don't fire as cron licks; add it with crontab -."
      : channel === 'cron'
        ? 'Not moved into the kernel crontab until the file is fixed; the installed crontab is unchanged.\nThe format is in the slicc-agent README.'
        : 'Ignored until the file is fixed.\nThe formats are in the slicc-agent README.',
    target: scopedTarget('cone', cone),
    severity: 'error',
    eventId: hash(`${file}\n${text}`),
  };
}

export const UNVERIFIED = "verified: false (the gateway couldn't check this request's signature)";

export function webhookLick(
  name: string,
  entry: WebhookEntry,
  delivery: WebhookDelivery
): LickEvent {
  const payload =
    typeof delivery.body === 'string' ? delivery.body : JSON.stringify(delivery.body, null, 2);
  const headers = Object.entries(delivery.headers ?? {})
    .map(([key, value]) => `${key}: ${value}`)
    .join('\n');
  return {
    channel: 'webhook',
    source: name,
    title: name,
    text: entry.message || `Webhook ${name} received a request`,
    body: [delivery.verified === false ? UNVERIFIED : '', headers, payload]
      .filter(Boolean)
      .join('\n\n'),
    target: entry.target,
    coalesce: false,
    ...(delivery.id ? { eventId: delivery.id } : {}),
    ...(entry.triage ? { triage: entry.triage } : {}),
    ...(delivery.taints?.length ? { taints: delivery.taints } : {}),
  };
}

function ended(error: unknown): string {
  const { code, message } = (typeof error === 'object' && error !== null ? error : {}) as Record<
    string,
    unknown
  >;
  const why = typeof message === 'string' && message ? message : 'no reason given';
  return typeof code === 'number' ? `${why} (${code})` : why;
}

export function controlLick(
  name: string,
  entry: WebhookEntry,
  delivery: WebhookDelivery,
  envelope: Record<string, unknown>
): LickEvent {
  const gap = envelope.type === 'gap';
  const delivered = headerOf(delivery.headers, 'webhook-id');
  const id = delivered ? `webhook:${delivered}` : delivery.id;
  const subscription = headerOf(delivery.headers, 'x-mcp-subscription-id');
  const lead = subscription ? [`subscription: ${subscription}`] : [];
  const { cursor } = envelope;
  const details = gap
    ? [
        `cursor: ${typeof cursor === 'string' ? cursor : JSON.stringify(cursor ?? null)}`,
        'The MCP server detected a gap: events before this cursor may have been skipped. Fetch the current state again if it matters.',
      ]
    : [
        `error: ${JSON.stringify(envelope.error ?? null, null, 2)}`,
        'The subscription no longer exists on the MCP server, so no more events will arrive. Subscribe again once the cause is fixed.',
      ];
  return {
    channel: 'webhook',
    source: name,
    title: name,
    text: gap
      ? `Webhook ${name}: events may have been skipped (MCP gap)`
      : `Webhook ${name}: the MCP server ended the subscription: ${ended(envelope.error)}`,
    body: [...lead, ...details].join('\n\n'),
    target: entry.target,
    coalesce: false,
    severity: gap ? 'warn' : 'error',
    ...(id ? { eventId: id } : {}),
    ...(delivery.taints?.length ? { taints: delivery.taints } : {}),
  };
}

async function webhookEvent(
  name: string,
  entry: WebhookEntry,
  delivery: WebhookDelivery,
  fetcher: typeof fetch | undefined
): Promise<LickEvent | undefined> {
  const envelope = envelopeOf(delivery);
  if (envelope?.type === 'verification') return undefined;
  if (envelope) return controlLick(name, entry, delivery, envelope);
  return webhookLick(name, entry, await withAttachment(delivery, fetcher));
}

async function webhooksIn(
  files: ConfigFiles,
  dir: string,
  context: Context
): Promise<{ entries: Map<string, WebhookEntry>; errors: ConfigError[] }> {
  const errors: ConfigError[] = [];
  const into = new Map<string, WebhookEntry>();
  for (const name of await files.list(dir, context)) {
    if (name.endsWith('.v6')) continue;
    const file = `${dir}/${name}`;
    const json = await files.read(file, context);
    if (json === undefined) continue;
    try {
      const entry = parseWebhook(file, json);
      into.set(entry.name, entry);
    } catch (error) {
      errors.push({ file, error: (error as Error).message });
    }
  }
  return { entries: into, errors };
}

function byUser(
  cronUser: LickSourcesOptions['cronUser'],
  place: LickDir,
  jobs: readonly LegacyJob[]
): Map<string, LegacyJob[]> {
  const users = new Map<string, LegacyJob[]>();
  for (const job of jobs) {
    const user = cronUser?.(job.target, place) ?? place.cone ?? ROOT_USER;
    users.set(user, [...(users.get(user) ?? []), job]);
  }
  return users;
}

async function relick(
  { env, cronUser }: Pick<LickSourcesOptions, 'env' | 'cronUser'>,
  place: LickDir,
  files: ConfigFiles,
  context: Context
): Promise<ConfigError[]> {
  const file = `${place.dir}/crontab.migrated`;
  const text = await files.read(file, context);
  if (text === undefined) return [];
  const errors: ConfigError[] = [];
  for (const [user, list] of byUser(cronUser, place, legacyJobs(text).jobs))
    for (const problem of await relickJobs(env, user, list, context))
      errors.push({ file, ...problem });
  return errors;
}

export function createLickSources(options: LickSourcesOptions): LickSources {
  const { harness, env, licks, home, trust } = options;
  const envAt = (place: LickDir) => (place.cone === null ? env : place.env);
  const deliver = (event: LickEvent, context: Context) => licks.deliver(event, context);
  const boots = booting(harness, options.cone, deliver, options.jobs);
  const dirsOf = options.dirs ?? (() => [{ dir: `${home}/${SLICC_DIR}`, home, cone: null }]);
  const watching = new Map<string, Watches>();
  const watchesOf = (place: LickDir, own: ExecutionEnv) => {
    let found = watching.get(place.dir);
    if (!found) {
      const retarget = (event: LickEvent, context: Context) =>
        deliver({ ...event, target: scopedTarget(event.target, place.cone) }, context);
      found = new Watches(own, trust, retarget, place.home, options.activity);
      watching.set(place.dir, found);
    }
    return found;
  };
  let webhooks = new Map<string, WebhookEntry>();
  const relicked = new Set<string>();
  let control: FileWatcher | undefined;
  let controlled = '';
  let reconcileTimer: ReturnType<typeof setTimeout> | undefined;
  let flushTimer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let lock: Promise<unknown> = Promise.resolve();
  const serial = <T>(operation: () => Promise<T>): Promise<T> => {
    const run = lock.then(operation, operation);
    lock = run.catch(() => undefined);
    return run;
  };

  async function reconcileNow(context: Context): Promise<void> {
    if (closed) return;
    const places = await dirsOf();
    const errors: { error: ConfigError; place: LickDir }[] = [];
    const hooks = new Map<string, WebhookEntry>();
    for (const place of places) {
      const own = envAt(place);
      if (!own) continue;
      const files = configFiles(own, trust);
      const known = relicked.has(place.dir);
      relicked.add(place.dir);
      const crontab = known ? [] : await relick(options, place, files, context);
      crontab.push(...(await migrate(place, own, files, context)));
      const watchErrors = await watchesOf(place, own).reconcile(`${place.dir}/watches`, context);
      const found = await webhooksIn(files, `${place.dir}/webhooks`, context);
      for (const entry of found.entries.values()) {
        const named = scoped(entry, place.cone);
        hooks.set(named.name, named);
      }
      for (const error of [...crontab, ...watchErrors, ...found.errors])
        errors.push({ error, place });
    }
    for (const [dir, watches] of [...watching])
      if (!places.some((place) => place.dir === dir && envAt(place))) {
        watching.delete(dir);
        await watches.close(context);
      }
    webhooks = hooks;
    for (const { error, place } of errors)
      await deliver(configLick(error, place.home, place.cone), context);
    await watchControl(places, context);
  }

  async function migrate(
    place: LickDir,
    own: ExecutionEnv,
    files: ConfigFiles,
    context: Context
  ): Promise<ConfigError[]> {
    const file = `${place.dir}/crontab`;
    const text = await files.read(file, context);
    if (!text?.trim()) return [];
    const { jobs, problems } = legacyJobs(text);
    if (problems.length) return problems.map((problem) => ({ file, ...problem }));
    const users = new Map<string, CronJob[]>();
    for (const [user, list] of byUser(options.cronUser, place, jobs))
      users.set(
        user,
        list.map((job) => ({
          name: job.name,
          schedule: job.schedule,
          command: sendCommand(job.target, job.message),
          line: job.line,
        }))
      );
    const errors: ConfigError[] = [];
    for (const [user, list] of users)
      for (const problem of await installJobs(env, user, list, context))
        errors.push({ file, ...problem });
    if (errors.length) return errors;
    const moved = `${file}.migrated`;
    await trust.writing(moved, new TextEncoder().encode(text), CLEAN_TAG, async () => {
      await own.writeFile(moved, text, context);
    });
    await own.remove(file, { force: true }, context);
    return [];
  }

  async function retire(context: Context): Promise<void> {
    const stored = (await harness.snapshot(LicksHostDoc, context))?.cron ?? {};
    const records = Object.values(stored);
    if (!records.length) return;
    for (const record of records)
      await harness.abortTask(record.task as TaskId, context).catch(() => undefined);
    await harness.commit(async (tx) => {
      (await tx.doc(LicksHostDoc)).cron = {};
    }, context);
  }

  async function watchControl(places: readonly LickDir[], context: Context): Promise<void> {
    const key = places.map((place) => place.dir).join('\n');
    if (key === controlled || closed) return;
    controlled = key;
    await control?.stop(context);
    const result = await env.watch(
      places.map((place) => ({ path: place.dir, recursive: true })),
      () => scheduleReconcile(context),
      context
    );
    control = result.ok ? result.value : undefined;
  }

  const reconcile = (context: Context) => serial(() => reconcileNow(context));

  function scheduleReconcile(context: Context): void {
    clearTimeout(reconcileTimer);
    reconcileTimer = setTimeout(() => {
      void reconcile(context).catch(() => undefined);
    }, 300);
  }

  async function flushIfWaiting(context: Context): Promise<void> {
    if (await licks.pending(context)) await licks.flush(context);
  }

  return {
    async start(context) {
      await licks.flush(context);
      await retire(context);
      await reconcile(context);
      flushTimer = setInterval(() => {
        void flushIfWaiting(context).catch(() => undefined);
      }, options.flushEvery ?? 2000);
    },
    reconcile,
    boot: boots.boot,
    async webhook(name, delivery, context) {
      const entry = webhooks.get(name);
      if (!entry) return false;
      const event = await webhookEvent(name, entry, delivery, options.fetch);
      const refused = idRefusal("A webhook delivery's id", event?.eventId);
      if (refused) throw new Error(refused);
      if (event) await deliver(event, context);
      return true;
    },
    async close(context) {
      closed = true;
      boots.stop();
      clearTimeout(reconcileTimer);
      clearInterval(flushTimer);
      await control?.stop(context);
      for (const watches of watching.values()) await watches.close(context);
    },
  };
}
