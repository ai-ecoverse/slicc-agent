import type { Context } from '@earendil-works/chord/context';
import type { Harness } from '@earendil-works/pi-durable';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import type { Agents, AgentsState } from '../agents.ts';
import { guestTagged, identified, recordedTags } from '../approvals/attributed.ts';
import { hadGuests } from '../files/doc.ts';
import { distinctTaints, type InheritedTaint } from '../guests/guard.ts';
import { reviewersOf } from '../guests/scoop.ts';
import { taggedTaints, UNKNOWN } from '../guests/tags.ts';
import { CONE_PREFIX } from '../kernel/accounts.ts';
import type { Lineage } from '../kernel/lineage.ts';
import { resolve } from '../kernel/paths.ts';
import { agentOfUser, envOf, type Layout, LEGACY, ROOT_USER } from '../layout.ts';
import { cronLick, tableHas } from '../licks/crontab.ts';
import { webhookDelivery } from '../licks/events.ts';
import { LICK_CHANNELS, type LickTarget } from '../licks/lick.ts';
import type { Licks } from '../licks/licks.ts';
import { scopedName, type WebhookDelivery } from '../licks/sources.ts';
import { findRole, missingRole, type Roles } from '../roles/roles.ts';
import { sprinklesOf } from '../sprinkles/cgi.ts';
import type { SprinkleLick } from '../sprinkles/index.ts';
import {
  addressOf,
  type Sender as ConeSender,
  coneLabel,
  crowded,
  describe,
  type Found,
  findCone,
  MESSAGE_CHANNEL,
  printable,
  reachOf,
  reachText,
  readTables,
  refusal,
  type Tables,
  tooLong,
} from './cones.ts';
import { callerOf as agentOf } from './identity.ts';
import type { Request, Runner } from './requests.ts';
import { retryEnded } from './retry.ts';
import { type Answer, findScoop, modelOf, type Scoops } from './service.ts';
import { cancelSync, detachSync, runSync, type SyncState } from './sync.ts';
import { callerTaints } from './taints.ts';

export const DEFAULT_WAIT_S = 30;
export const MAX_DEPTH = 3;
export const RUN_DIR = '/var/lib/slicc/agent/scoops';

export const THINKING = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh']);
const EFFORT: Record<string, string> = { low: 'low', medium: 'medium', high: 'high', max: 'xhigh' };

export const USAGE = `usage:
  agent [options] <prompt>                                        run a scoop, wait, print its answer
  agent --async [options] <prompt>                                start a scoop, print its handle
  agent <cwd> <allowed-commands> <prompt>                         the same as a synchronous run, in v6's form
  agent list [--agents | --cones] | status <handle> | rename <handle> <name>
  agent send <handle> [--follow-up] (<message> | --file <path> | -)
  agent send <cone> [--follow-up] (<message> | --file <path> | -)   message a cone: cone (yours), its user or its name
  agent send <target> --lick=<cron|webhook> [--source <name>] (<message> | --file <path> | -)
  agent send parent <note>                                        from a scoop: a progress note to its cone
  agent wait <handle>... [--timeout <seconds>] [--notify]
  agent stop <handle>
  agent retry <task id>                                           a stopped task cannot be resumed; submit the work again
  agent workflow run|list|status|stop|save ...                    Claude Code workflows; agent workflow help

options:
  --name <name>  --agent <role>  --model <provider/model>  --thinking <level> | --effort <low|medium|high|max>
  --tools <a,b>  --read-only <path,path>  --system-prompt <text> | --system-prompt-file <path>
  --background-after <seconds>  --persist-session | --no-persist-session

<prompt> is exactly one of --prompt <text>, --prompt @<path> (the prompt is that file), --file <path>
(the same) or - (stdin). A scoop gets one prompt: put the whole request in it.

A cone may message its own cone and cones whose user shares a group with it (not root, sudo or users);
root may message any cone. Any other cone needs sudo -u <its user> agent send <its user> …, which the
sudoers policy allows or refuses. The message arrives as a cone-message lick that names its sender.

A synchronous run removes the scoop's folder afterwards. Its transcript is archived in
/tmp/agent-sessions/<handle>.md, in /home/sessions/<handle>.md with --persist-session, or nowhere
with --no-persist-session. subagent is the same command: subagent spawn = agent --async.
`;

export interface CliOptions {
  env: ExecutionEnv;
  harness: Harness;
  agents: Agents;
  scoops: Scoops;
  roles: () => Promise<Roles>;
  alive?: (pid: number) => Promise<boolean>;
  now?: () => number;
  memory?: (argv: readonly string[], caller: string | null, context: Context) => Promise<Answer>;
  gelatiere?: (
    argv: readonly string[],
    caller: string | null,
    context: Context,
    taints?: readonly InheritedTaint[]
  ) => Promise<Answer>;
  freezer?: (
    argv: readonly string[],
    caller: string | null,
    context: Context,
    asker?: { user: string | null; cwd: string }
  ) => Promise<Answer>;
  models?: (argv: readonly string[], caller: string | null, context: Context) => Promise<Answer>;
  layout?: Layout;
  panel?: (argv: readonly string[], caller: PanelCaller, context: Context) => Promise<Answer>;
  licks?: Pick<Licks, 'deliver' | 'waiting'>;
  webhook?: (name: string, delivery: WebhookDelivery, context: Context) => Promise<boolean>;
  sprinkle?: (id: string, ask: SprinkleLick, context: Context) => Promise<string | undefined>;
  workflow?: (
    argv: readonly string[],
    who: Caller & { taints: InheritedTaint[] },
    request: Request,
    context: Context
  ) => Promise<Answer>;
}

export interface PanelCaller {
  agentId: string | null;
  cone: string;
  tab: string | null;
}

export type Deps = CliOptions & { now: () => number; sync: SyncState; layout: Layout };

export interface Caller {
  id: string | null;
  cone: string;
  fromAgent: boolean;
  scoop: string | null;
  depth: number;
  tagged?: InheritedTaint[];
  via?: string;
  hop?: number;
  guest?: boolean;
}

export type Flags = { values: Map<string, string[]>; switches: Set<string>; rest: string[] };

export const ok = (out: string): Answer => ({ code: 0, out });
export const fail = (out: string, code = 1): Answer => ({ code, out: `agent: ${out}\n` });

export function isAnswer(value: unknown): value is Answer {
  return typeof value === 'object' && value !== null && 'code' in value && 'out' in value;
}

export function flags(argv: readonly string[], withValue: readonly string[]): Flags {
  const values = new Map<string, string[]>();
  const switches = new Set<string>();
  const rest: string[] = [];
  for (let at = 0; at < argv.length; at++) {
    const arg = argv[at] as string;
    if (withValue.includes(arg)) {
      const value = argv[at + 1];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      values.set(arg, [...(values.get(arg) ?? []), value]);
      at++;
    } else if (arg.startsWith('--')) switches.add(arg);
    else rest.push(arg);
  }
  return { values, switches, rest };
}

export function last(parsed: Flags, flag: string): string | undefined {
  return parsed.values.get(flag)?.at(-1);
}

function claimed(agents: Agents, caller: string): Caller | undefined {
  const state = agents.state();
  if (caller.startsWith('cone:') && state.cones[caller.slice(5)]) {
    const cone = caller.slice(5);
    return { id: `cone:${cone}`, cone, fromAgent: true, scoop: null, depth: 0 };
  }
  const record = caller.startsWith('scoop:') ? state.scoops[caller] : undefined;
  if (record)
    return { id: caller, cone: record.cone, fromAgent: true, scoop: caller, depth: record.depth };
  return undefined;
}

export class CallerError extends Error {}

export async function taintsOf(deps: Deps, request: Request, who: Caller, context: Context) {
  const state = deps.agents.state();
  const own = await callerTaints(deps.harness, state, who, request.caller, context);
  const via = who.via ? claimed(deps.agents, who.via) : undefined;
  const through = via ? await callerTaints(deps.harness, state, via, '', context) : [];
  const more = [...through, ...(who.tagged ?? [])];
  return more.length ? distinctTaints([...own, ...more]) : own;
}

function anonymous(agents: Agents): Caller {
  return { id: null, cone: agents.activeCone(), fromAgent: false, scoop: null, depth: 0 };
}

export function callerOf(agents: Agents, request: Request, lineage: Lineage | undefined): Caller {
  if (!lineage) throw new CallerError("can't tell which process is asking from the process table");
  const walked = lineage.agent === null ? undefined : agentOf(agents, lineage.agent);
  const user = request.user;
  if (!user || user === ROOT_USER) {
    if (request.caller && request.caller !== walked)
      throw new CallerError(
        `SLICC_AGENT says ${request.caller}, but this process belongs to ${walked ?? 'no agent'}; SLICC_AGENT can't change who you are, sudo -u <user> ${request.as} … does`
      );
    return (walked ? claimed(agents, walked) : undefined) ?? anonymous(agents);
  }
  const own = agentOfUser(agents.state(), user);
  if (request.caller && request.caller !== own)
    throw new CallerError(
      `SLICC_AGENT says ${request.caller}, but you are ${user}; SLICC_AGENT can't change who you are, sudo -u <user> ${request.as} … does`
    );
  const found = own ? claimed(agents, own) : undefined;
  if (!found) throw new CallerError(`${user} is no cone or live scoop`);
  return walked && walked !== own ? { ...found, via: walked } : found;
}

const UNCHECKED = new Set(['__cancel', '__detach']);

const HELP = new Set(['help', '--help', '-h']);

const helps = (request: Request): boolean =>
  request.as !== 'panel' && HELP.has(request.argv[0] ?? '');

function unchecked(request: Request): boolean {
  return request.as === 'agent' && UNCHECKED.has(request.argv[0] ?? '');
}

function sameArgs(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((arg, at) => arg === b[at]);
}

function runsCommand(argv: readonly string[], request: Request): boolean {
  return argv.some(
    (arg, at) =>
      at > 0 && arg.split('/').at(-1) === request.as && sameArgs(argv.slice(at + 1), request.argv)
  );
}

async function uidOf(deps: Deps, user: string, context: Context): Promise<number | undefined> {
  const read = await deps.env.readTextFile('/etc/passwd', context);
  const line = read.ok ? read.value.split('\n').find((entry) => entry.startsWith(`${user}:`)) : '';
  const uid = Number(line?.split(':')[2] ?? Number.NaN);
  return Number.isInteger(uid) ? uid : undefined;
}

async function attested(
  deps: Deps,
  request: Request,
  context: Context
): Promise<Lineage | undefined> {
  const lineage = await deps.scoops.lineage(request.pid);
  if (!lineage) return undefined;
  if (!runsCommand(lineage.argv, request))
    throw new CallerError(`process ${request.pid} is not this ${request.as} call`);
  if (request.user && lineage.uid !== (await uidOf(deps, request.user, context)))
    throw new CallerError(
      `process ${request.pid} does not run as ${request.user}; USER doesn't choose who you are, sudo -u ${request.user} ${request.as} … does`
    );
  return lineage;
}

async function tagTaints(
  deps: Deps,
  lineage: Lineage | undefined,
  context: Context
): Promise<InheritedTaint[]> {
  const tags = lineage ? [...lineage.tags, ...recordedTags(lineage), ...lineage.recent] : [];
  return tags.length ? taggedTaints(deps.harness, tags, context) : [];
}

function withTags(who: Caller, tagged: readonly InheritedTaint[]): Caller {
  return tagged.length ? { ...who, tagged: [...tagged] } : who;
}

function withSudo(who: Caller, lineage: Lineage | undefined): Caller {
  return lineage?.hop ? { ...who, hop: lineage.hop.uid } : who;
}

const stampOf = (request: Request, lineage: Lineage) => {
  const root = !request.user || request.user === ROOT_USER;
  return { stamp: { uid: lineage.uid ?? (root ? 0 : undefined), tags: lineage.tags } };
};

function withGuest(who: Caller, request: Request, lineage: Lineage | undefined): Caller {
  const guest =
    lineage && (guestTagged(stampOf(request, lineage)) || recordedTags(lineage).length > 0);
  return guest ? { ...who, guest } : who;
}

export const unidentified = (as: string): string =>
  `SLICC can't tell who started this program, so it can't use ${as}`;

async function refusedJob(deps: Deps, request: Request, context: Context): Promise<void> {
  const job = request.cron?.job as string;
  const marked = (await hadGuests(deps.harness, context))
    ? { taints: [UNKNOWN], followUp: true }
    : {};
  await deps.licks?.deliver(
    {
      channel: 'cron',
      source: job,
      title: job,
      text: `[the cron job ${job} can't use ${request.as}]`,
      body: `SLICC can't tell who set up this job, so it refused its ${request.as} command. Tell the user. If they want to keep the job, set it up again with crontab.`,
      target: cronHome(deps, request),
      severity: 'warn',
      coalesce: false,
      eventId: `unidentified:${request.user ?? ROOT_USER}:${job}:${request.as}`,
      ...marked,
    },
    context
  );
}

async function admitted(
  deps: Deps,
  request: Request,
  lineage: Lineage | undefined,
  lick: boolean,
  context: Context
): Promise<void> {
  if (!lineage || identified(stampOf(request, lineage), lineage)) return;
  const user = request.user ?? ROOT_USER;
  const listed =
    request.cron !== undefined && (await tableHas(deps.env, user, request.cron.job, context));
  if (listed && lick) return;
  if (listed) await refusedJob(deps, request, context);
  throw new CallerError(unidentified(request.as));
}

export async function readText(
  deps: Deps,
  value: string,
  request: Request,
  context: Context
): Promise<string> {
  const env = await envOf(deps.layout, deps.env, request.user ?? null, context);
  const read = await env.readTextFile(resolve(request.cwd, value), context);
  if (!read.ok) throw new Error(`can't read ${value}: ${read.error.message}`);
  return read.value;
}

export const PROMPT_FORMS = '--prompt <text>, --prompt @<path>, --file <path> or -';

function promptSources(argv: readonly string[]): [string, string][] {
  const found: [string, string][] = [];
  for (let at = 0; at < argv.length; at++) {
    const arg = argv[at];
    if (arg === '--prompt' || arg === '--file') found.push([arg, argv[++at] ?? '']);
    else if (arg === '-') found.push(['-', '']);
  }
  return found;
}

async function promptFile(
  deps: Deps,
  path: string,
  request: Request,
  context: Context
): Promise<string> {
  if (!path) throw new Error('--prompt @ needs a path, such as --prompt @brief.md');
  try {
    return await readText(deps, path, request, context);
  } catch (error) {
    throw new Error(
      `${(error as Error).message}; --prompt @<path> reads the prompt from a file, so pass text that starts with @ on stdin with -`
    );
  }
}

export async function promptOf(
  deps: Deps,
  argv: readonly string[],
  request: Request,
  context: Context
): Promise<string | Answer> {
  const found = promptSources(argv);
  if (found.length > 1)
    return fail(
      `give the scoop one prompt: ${PROMPT_FORMS}, not ${found.map(([flag]) => flag).join(' and ')}; put the whole request in it, or in one file with --prompt @<path>`,
      2
    );
  const [flag, value] = found[0] ?? ['', ''];
  const text =
    flag === '-'
      ? request.stdin
      : flag === '--file'
        ? await readText(deps, value, request, context)
        : value.startsWith('@')
          ? await promptFile(deps, value.slice(1), request, context)
          : value;
  return text.trim() ? text : '';
}

export type Choice = {
  model?: { provider: string; modelId: string };
  thinking?: string;
  tools?: string[];
};

function toolList(listed: string | undefined): string[] | undefined {
  if (listed === undefined || listed === 'auto' || listed === 'full') return undefined;
  return listed
    .split(',')
    .map((tool) => tool.trim())
    .filter(Boolean);
}

export function choices(parsed: Flags): Choice | Answer {
  const provider = last(parsed, '--provider');
  const modelText = last(parsed, '--model');
  const model = modelText
    ? provider
      ? { provider, modelId: modelText }
      : modelOf(modelText)
    : undefined;
  if (modelText && !model)
    return fail('--model needs provider/model, or --provider with --model', 2);
  const effort = last(parsed, '--effort');
  if (effort && !EFFORT[effort]) return fail('--effort must be low, medium, high or max', 2);
  const thinking = last(parsed, '--thinking') ?? (effort ? EFFORT[effort] : undefined);
  if (thinking && !THINKING.has(thinking))
    return fail(`--thinking must be one of ${[...THINKING].join(', ')}`, 2);
  if (last(parsed, '--tools') === 'output')
    return fail('--tools output needs --schema-b64, which is not supported in SLICC yet', 2);
  const tools = toolList(last(parsed, '--tools'));
  return {
    ...(model ? { model } : {}),
    ...(thinking ? { thinking } : {}),
    ...(tools ? { tools } : {}),
  };
}

export async function role(deps: Deps, parsed: Flags) {
  const roles = await deps.roles();
  const name = last(parsed, '--agent');
  const found = name ? findRole(roles, name) : undefined;
  if (name && !found)
    return {
      roles,
      error: fail(missingRole(roles, name, '; `agent list --agents` shows them')),
    };
  return { roles, role: found };
}

function handle(deps: Deps, who: Caller, name: string | undefined) {
  return name ? findScoop(deps.agents.state(), name, who.fromAgent ? who.cone : null) : undefined;
}

async function reviewing(
  deps: Deps,
  who: Caller,
  [id, record]: [string, { name: string }],
  context: Context
) {
  if (!who.fromAgent || who.scoop) return undefined;
  const reviewers = await reviewersOf(deps.harness, deps.agents.state(), who.cone, context);
  if (!reviewers.includes(id)) return undefined;
  return fail(
    `the scoop ${record.name} reviews this guest run's requests, so this run can't ask anything of it`
  );
}

const ASYNC_VALUES = [
  '--name',
  '--agent',
  '--provider',
  '--model',
  '--thinking',
  '--effort',
  '--tools',
  '--prompt',
  '--file',
];
const ASYNC_SWITCHES = new Set(['--async', '--no-extensions', '--no-skills', '--no-context-files']);
const UNSUPPORTED = new Set([
  '--no-prompt-templates',
  '--session',
  '--resume',
  '--image',
  '--no-escalate',
  '--minimal',
  '--usage',
  '--schema-b64',
  '--cwd',
]);

export function unsupported(argv: readonly string[]): Answer | undefined {
  const found = argv.find((arg) => UNSUPPORTED.has(arg) || arg.startsWith('--image='));
  return found ? fail(`${found} is not supported in SLICC yet`, 2) : undefined;
}

export async function spawnAsync(
  deps: Deps,
  request: Request,
  who: Caller,
  argv: readonly string[],
  context: Context
) {
  if (who.scoop) return fail('a scoop cannot start async scoops; run agent without --async');
  const refused = unsupported(argv);
  if (refused) return refused;
  const parsed = flags(argv, ASYNC_VALUES);
  const unknown = [...parsed.switches].find((flag) => !ASYNC_SWITCHES.has(flag));
  if (unknown) return fail(`unknown option ${unknown}`, 2);
  const given = await promptOf(deps, argv, request, context);
  if (isAnswer(given)) return given;
  if (!given) return fail(`--async needs a prompt: ${PROMPT_FORMS}`, 2);
  const chosen = choices(parsed);
  if (isAnswer(chosen)) return chosen;
  const found = await role(deps, parsed);
  if (found.error) return found.error;
  const taints = await taintsOf(deps, request, who, context);
  return deps.scoops.spawn(
    {
      cone: who.cone,
      kind: 'async',
      name: last(parsed, '--name') ?? found.role?.name ?? 'scoop',
      ...(found.role ? { role: found.role } : {}),
      ...(chosen.model ? { model: chosen.model } : {}),
      ...(chosen.thinking ? { thinking: chosen.thinking as never } : {}),
      ...(chosen.tools ? { tools: chosen.tools } : {}),
      prompts: [given],
      origin: request.cwd,
      fromAgent: who.fromAgent,
      request: request.id,
      limits: found.roles.limits,
      taints,
    },
    context
  );
}

async function listAgents(deps: Deps): Promise<Answer> {
  const roles = await deps.roles();
  const lines = roles.roles.map(
    (entry) =>
      `${entry.name}\t${entry.source}\t${entry.description}${entry.aliases.length ? ` (also ${entry.aliases.join(', ')})` : ''}`
  );
  return ok(
    `${[
      ...lines,
      '',
      'Agent files are read from the built-in roles, installed packages (pi-subagents.agents) and ~/.pi/agent/agents.',
      "A project's .pi/agents folder is read only once the folder is trusted, which SLICC doesn't support yet.",
      ...roles.warnings.map((warning) => `warning: ${warning}`),
    ].join('\n')}\n`
  );
}

async function listCones(deps: Deps, request: Request, who: Caller, context: Context) {
  if (who.scoop) return fail(SCOOP_SENDS);
  const state = deps.agents.state();
  const tables = await readTables(deps.env, context);
  const sender = request.user ?? ROOT_USER;
  const rows = Object.entries(state.cones).map(([id, record]) => {
    const how =
      who.fromAgent && id === who.cone ? 'you' : reachText(reachOf(tables, sender, id), id);
    return `${addressOf(id, who.cone)}\t${printable(record.name)}\t${how}`;
  });
  return ok(`${rows.join('\n')}\n`);
}

async function list(deps: Deps, request: Request, who: Caller, context: Context): Promise<Answer> {
  if (request.argv.includes('--agents')) return listAgents(deps);
  if (request.argv.includes('--cones')) return listCones(deps, request, who, context);
  const rows = await deps.scoops.list(who.cone, context);
  if (!rows.length) return ok('no scoops\n');
  return ok(
    `${rows.map((row) => `${row.folder}\t${printable(row.name)}\t${printable(row.role ?? '-')}\t${row.busy ? 'working' : 'idle'}`).join('\n')}\n`
  );
}

async function status(
  deps: Deps,
  request: Request,
  who: Caller,
  context: Context
): Promise<Answer> {
  const found = handle(deps, who, request.argv[1]);
  if (!found) return fail(noTarget(deps, who, request.argv[1] ?? ''));
  const [, record] = found;
  const busy = await deps.scoops.busy(record.conversation, context);
  return ok(
    `${[
      `handle: ${record.folder}`,
      `name: ${printable(record.name)}`,
      `role: ${printable(record.role ?? '-')}`,
      `kind: ${record.kind}`,
      `state: ${busy ? 'working' : 'idle'}`,
      `folder: ${deps.layout.scoopRoot(record.folder)}`,
      `reports: ${deps.layout.reports(record.folder, record.cone)}`,
    ].join('\n')}\n`
  );
}

async function message(
  deps: Deps,
  parsed: Flags,
  request: Request,
  context: Context
): Promise<string> {
  const file = last(parsed, '--file');
  if (file) return readText(deps, file, request, context);
  return parsed.rest.includes('-') ? request.stdin : parsed.rest.join(' ');
}

const SCOOP_SENDS =
  'a scoop can only send to its parent: agent send parent …; its cone can message other cones';

function senderOf(deps: Deps, request: Request, who: Caller, tables: Tables): ConeSender {
  const user = request.user ?? ROOT_USER;
  if (who.hop === undefined) return { user, agent: who.id };
  const by = tables.names.get(who.hop) ?? String(who.hop);
  const root = user === ROOT_USER;
  const walked = root ? who.id : who.via;
  return {
    user,
    agent: root ? null : who.id,
    hop: {
      user: by,
      agent: walked ?? agentOfUser(deps.agents.state(), by) ?? null,
      sudo: who.hop !== 0,
    },
  };
}

async function coneSend(
  deps: Deps,
  request: Request,
  who: Caller,
  target: Found,
  followUp: boolean,
  text: string,
  context: Context
): Promise<Answer> {
  if (!deps.licks) return fail("licks are not available in this agent, so it can't message cones");
  const long = tooLong(text);
  if (long) return fail(long, 2);
  const state = deps.agents.state();
  const tables = await readTables(deps.env, context);
  const sender = senderOf(deps, request, who, tables);
  const reach = reachOf(tables, sender.user, target.id);
  if (reach.kind === 'sudo') return fail(refusal(state, sender.user, target.id));
  const { source, ...shown } = describe(state, sender);
  const waiting = await deps.licks.waiting(
    `${CONE_PREFIX}${target.id}`,
    MESSAGE_CHANNEL,
    source,
    context
  );
  const full = crowded(state, target.id, waiting);
  if (full) return fail(full);
  const taints = await taintsOf(deps, request, who, context);
  await deps.licks.deliver(
    {
      channel: MESSAGE_CHANNEL,
      source,
      ...shown,
      body: text.trimEnd(),
      target: `${CONE_PREFIX}${target.id}`,
      coalesce: false,
      eventId: request.id,
      ...(followUp ? { followUp } : {}),
      ...(taints.length ? { taints } : {}),
    },
    context
  );
  const own = reach.kind === 'self' && !sender.hop ? ', your own cone' : '';
  return ok(`sent to ${coneLabel(state, target.id)}${own}\n`);
}

function noTarget(deps: Deps, who: Caller, name: string): string {
  const state = deps.agents.state();
  const missing = noScoop(state, name);
  const cone = name.startsWith('scoop:') ? undefined : findCone(state, name, who.cone);
  if (!cone || 'error' in cone) return missing;
  return `${missing}; ${printable(name)} is the cone ${coneLabel(state, cone.id)}, and agent send ${addressOf(cone.id, who.cone)} … messages it`;
}

function unknownTarget(state: Readonly<AgentsState>, name: string): string {
  const missing = noScoop(state, name);
  if (missing !== `there is no scoop ${printable(name)}`) return missing;
  return `there is no scoop or cone ${printable(name)}; agent list shows your scoops, agent list --cones the cones you can message`;
}

async function send(deps: Deps, request: Request, who: Caller, context: Context): Promise<Answer> {
  const parsed = flags(request.argv.slice(2), ['--file']);
  const unknown = [...parsed.switches].find((flag) => flag !== '--follow-up');
  if (unknown) return fail(`unknown option ${unknown}`, 2);
  const text = await message(deps, parsed, request, context);
  if (!text.trim()) return fail('send needs a message, --file or -', 2);
  const name = request.argv[1] ?? '';
  if (name === 'parent') {
    if (!who.scoop) return fail('only a scoop has a parent to send to');
    return deps.scoops.note(who.scoop, text, await taintsOf(deps, request, who, context), context);
  }
  if (who.scoop) return fail(SCOOP_SENDS);
  const state = deps.agents.state();
  const found = handle(deps, who, name);
  const cone = name.startsWith('scoop:') ? undefined : findCone(state, name, who.cone);
  const followUp = parsed.switches.has('--follow-up');
  if (found && cone && !('error' in cone))
    return fail(
      `${printable(name)} is both the scoop ${found[1].folder} and the cone ${coneLabel(state, cone.id)}; send to scoop:${found[1].folder} or ${CONE_PREFIX}${cone.id}`
    );
  if (!found && cone)
    return 'error' in cone
      ? fail(cone.error)
      : coneSend(deps, request, who, cone, followUp, text, context);
  if (!found) return fail(unknownTarget(state, name));
  const refused = await reviewing(deps, who, found, context);
  if (refused) return refused;
  const taints = await taintsOf(deps, request, who, context);
  return deps.scoops.feed(
    found[0],
    text,
    { fromAgent: who.fromAgent, request: request.id, followUp, target: who.id, taints },
    context
  );
}

function cronHome(deps: Deps, request: Request): LickTarget {
  const user = request.user && request.user !== ROOT_USER ? request.user : undefined;
  const own = user ? agentOfUser(deps.agents.state(), user) : undefined;
  return (own as LickTarget | undefined) ?? 'cone';
}

function cronTarget(deps: Deps, request: Request, name: string): LickTarget | Answer {
  const state = deps.agents.state();
  if (!name) return fail('send needs cone or a scoop handle', 2);
  const user = request.user && request.user !== ROOT_USER ? request.user : undefined;
  const own = user ? agentOfUser(state, user) : undefined;
  if (user && !own) return fail(`${user} is no cone or scoop`);
  if (own?.startsWith('scoop:')) {
    const record = state.scoops[own] as { name: string };
    const mine = [own, own.slice('scoop:'.length), record.name].includes(name);
    return mine
      ? (own as LickTarget)
      : fail("a scoop's cron job can only send to the scoop itself");
  }
  const cone = own ? own.slice(CONE_PREFIX.length) : null;
  const home: LickTarget = cone ? `cone:${cone}` : 'cone';
  if (name === 'cone') return home;
  return (findScoop(state, name, cone)?.[0] as LickTarget | undefined) ?? home;
}

const PROCESS_LICKS = ['cron', 'webhook'];
const PLAIN_SEND = 'to message a cone, leave out --lick: agent send <cone> …';

function expanded(argv: readonly string[]): string[] {
  return argv.flatMap((arg) => {
    const at = arg.indexOf('=');
    const name = arg.slice(0, at);
    return at > 0 && (name === '--lick' || name === '--source') ? [name, arg.slice(at + 1)] : [arg];
  });
}

function refusedChannel(channel: string): Answer {
  const own = (LICK_CHANNELS as readonly string[]).includes(channel);
  const what = own
    ? `--lick=${channel} is the agent's own channel`
    : `there is no lick channel "${channel}"`;
  return fail(
    `${what}; a process may send ${PROCESS_LICKS.map((name) => `--lick=${name}`).join(' or ')}; ${PLAIN_SEND}`,
    2
  );
}

type Sender = { who: Caller; spawned: boolean };

async function cronSend(
  deps: Deps,
  licks: Pick<Licks, 'deliver'>,
  request: Request,
  parsed: Flags,
  sender: Sender,
  context: Context
): Promise<Answer> {
  if (!request.cron)
    return fail(
      `--lick=cron only works inside a cron job, which sets SLICC_CRON_JOB; ${PLAIN_SEND}`
    );
  if (sender.spawned)
    return fail(
      `--lick=cron only works inside a cron job, and an agent's bash started this one; ${PLAIN_SEND}`
    );
  if (last(parsed, '--source') !== undefined)
    return fail("--source is for --lick=webhook; a cron lick is named by its job's # name:", 2);
  const target = cronTarget(deps, request, parsed.rest[0] ?? '');
  if (isAnswer(target)) return target;
  const text = (await message(deps, unnamed(parsed), request, context)).trim();
  const taints = await taintsOf(deps, request, sender.who, context);
  const lick = cronLick(request.cron, target, text);
  await licks.deliver(taints.length ? { ...lick, taints } : lick, context);
  return ok('');
}

function webhookScope(deps: Deps, request: Request): string | null | Answer {
  const user = request.user && request.user !== ROOT_USER ? request.user : undefined;
  if (!user) return null;
  const own = agentOfUser(deps.agents.state(), user);
  if (!own) return fail(`${user} is no cone or scoop`);
  if (own.startsWith('scoop:')) return fail("a scoop can't send webhook licks; its cone can");
  return own.slice(CONE_PREFIX.length);
}

async function webhookSend(
  deps: Deps,
  request: Request,
  parsed: Flags,
  sender: Sender,
  context: Context
): Promise<Answer> {
  if (!deps.webhook) return fail('webhooks are not available in this agent');
  const source = last(parsed, '--source');
  if (!source)
    return fail('--lick=webhook needs --source <name>, for ~/.slicc/webhooks/<name>.json', 2);
  if (parsed.rest[0] !== 'cone')
    return fail('a webhook lick goes to the cone: agent send cone --lick=webhook …', 2);
  const scope = webhookScope(deps, request);
  if (isAnswer(scope)) return scope;
  const text = await message(deps, unnamed(parsed), request, context);
  if (!text.trim()) return fail('send needs a message, --file or -', 2);
  const taints = await taintsOf(deps, request, sender.who, context);
  const delivered = await deps.webhook(
    scopedName(source, scope),
    { ...webhookDelivery(text.trimEnd()), taints },
    context
  );
  return delivered
    ? ok('')
    : fail(`there is no webhook ${source}; add ~/.slicc/webhooks/${source}.json`);
}

async function sprinkleSend(
  deps: Deps,
  request: Request,
  parsed: Flags,
  lineage: Lineage | undefined,
  tagged: readonly InheritedTaint[],
  context: Context
): Promise<Answer> {
  const ids = sprinklesOf(lineage?.tags ?? []);
  if (ids.length !== 1 || !deps.sprinkle) return refusedChannel('sprinkle');
  const text = (await message(deps, unnamed(parsed), request, context)).trim();
  if (!text) return fail('send needs a message, --file or -', 2);
  const refused = await deps.sprinkle(
    ids[0] as string,
    {
      target: parsed.rest[0] ?? '',
      source: last(parsed, '--source') ?? null,
      text,
      user: request.user ?? null,
      taints: distinctTaints(tagged),
    },
    context
  );
  return refused ? fail(refused) : ok('');
}

function unnamed(parsed: Flags): Flags {
  return { ...parsed, rest: parsed.rest.slice(1) };
}

async function lickSend(
  deps: Deps,
  request: Request,
  lineage: Lineage | undefined,
  tagged: readonly InheritedTaint[],
  context: Context
): Promise<Answer> {
  const parsed = flags(request.argv.slice(1), ['--file', '--lick', '--source']);
  const unknown = [...parsed.switches][0];
  if (unknown) return fail(`unknown option ${unknown}`, 2);
  const channel = last(parsed, '--lick') ?? '';
  if (channel === 'sprinkle') return sprinkleSend(deps, request, parsed, lineage, tagged, context);
  if (!PROCESS_LICKS.includes(channel)) return refusedChannel(channel);
  if (!deps.licks) return fail('licks are not available in this agent');
  const sender = {
    who: withTags(callerOf(deps.agents, request, lineage), tagged),
    spawned: (lineage as Lineage).spawned,
  };
  return channel === 'cron'
    ? cronSend(deps, deps.licks, request, parsed, sender, context)
    : webhookSend(deps, request, parsed, sender, context);
}

async function latest(
  deps: Deps,
  record: { folder: string; cone: string },
  context: Context
): Promise<string> {
  const dir = deps.layout.reports(record.folder, record.cone);
  const env = await envOf(deps.layout, deps.env, record.cone, context).catch(() => undefined);
  if (!env) return '(no answer yet)';
  const listed = await env.listDir(dir, context);
  if (!listed.ok || !listed.value.length) return '(no answer yet)';
  const newest = [...listed.value].sort(
    (a, b) => Number.parseInt(b.name, 10) - Number.parseInt(a.name, 10)
  )[0];
  const read = await env.readTextFile(`${dir}/${newest?.name}`, context);
  return read.ok ? read.value.trimEnd() : '(no answer yet)';
}

function waitTargets(deps: Deps, who: Caller, rest: readonly string[]): string[] | Answer {
  if (!rest.length) return fail('wait needs at least one handle', 2);
  const missing = rest.filter((name) => !handle(deps, who, name));
  if (missing.length) return fail(missing.map((name) => noTarget(deps, who, name)).join('; '));
  return rest.map((name) => (handle(deps, who, name) as [string, unknown])[0]);
}

async function block(
  deps: Deps,
  ids: string[],
  seconds: number,
  context: Context
): Promise<Answer> {
  const deadline = deps.now() + seconds * 1000;
  let open = await deps.scoops.working(ids, context);
  while (open.length && deps.now() < deadline) {
    await new Promise((done) => setTimeout(done, 200));
    open = await deps.scoops.working(ids, context);
  }
  const state = deps.agents.state();
  const sections: string[] = [];
  for (const id of ids) {
    const record = state.scoops[id];
    if (record)
      sections.push(
        `## ${record.folder}${open.includes(id) ? ' (still working)' : ''}\n${await latest(deps, record, context)}`
      );
  }
  const body = `${sections.join('\n\n')}\n`;
  if (!open.length) return ok(body);
  const still = open.map((id) => state.scoops[id]?.folder).join(', ');
  return { code: 1, out: `${body}agent: timed out after ${seconds}s; still working: ${still}\n` };
}

async function wait(deps: Deps, request: Request, who: Caller, context: Context): Promise<Answer> {
  const parsed = flags(request.argv.slice(1), ['--timeout']);
  const unknown = [...parsed.switches].find((flag) => flag !== '--notify');
  if (unknown) return fail(`unknown option ${unknown}`, 2);
  const seconds = Number(last(parsed, '--timeout') ?? DEFAULT_WAIT_S);
  if (!Number.isInteger(seconds) || seconds <= 0)
    return fail('--timeout must be a positive whole number of seconds', 2);
  const ids = waitTargets(deps, who, parsed.rest);
  if (isAnswer(ids)) return ids;
  if (!parsed.switches.has('--notify')) return block(deps, ids, seconds, context);
  if (!who.fromAgent || who.scoop)
    return fail('wait --notify is for a cone; a terminal waits with agent wait');
  const taints = await taintsOf(deps, request, who, context);
  await deps.scoops.notifyWhenDone(who.cone, ids, deps.now() + seconds * 1000, taints, context);
  return ok(`you'll get one scoop-wait lick when ${ids.length > 1 ? 'they are' : 'it is'} done\n`);
}

async function stop(deps: Deps, request: Request, who: Caller, context: Context): Promise<Answer> {
  if (who.scoop) return fail('a scoop cannot stop scoops');
  const found = handle(deps, who, request.argv[1]);
  if (!found) return fail(noTarget(deps, who, request.argv[1] ?? ''));
  const refused = await reviewing(deps, who, found, context);
  if (refused) return refused;
  return deps.scoops.stop(found[0], who.fromAgent, context);
}

async function rename(
  deps: Deps,
  request: Request,
  who: Caller,
  context: Context
): Promise<Answer> {
  if (who.scoop) return fail('a scoop cannot rename scoops');
  const found = handle(deps, who, request.argv[1]);
  if (!found) return fail(noTarget(deps, who, request.argv[1] ?? ''));
  const refused = await reviewing(deps, who, found, context);
  if (refused) return refused;
  const taints = await taintsOf(deps, request, who, context);
  return deps.scoops.rename(found[0], request.argv.slice(2).join(' '), taints, context);
}

const retry: Verb = async (_deps, request, who) => retryEnded(request.argv[1], who.fromAgent);

type Verb = (deps: Deps, request: Request, who: Caller, context: Context) => Promise<Answer>;

const help: Verb = async () => ok(USAGE);

const VERBS: Record<string, Verb> = {
  list,
  status,
  send,
  wait,
  stop,
  rename,
  retry,
  workflow: async (deps, request, who, context) =>
    deps.workflow
      ? deps.workflow(
          request.argv.slice(1),
          { ...who, taints: await taintsOf(deps, request, who, context) },
          request,
          context
        )
      : fail('workflows are not available in this agent'),
  help,
  '--help': help,
  '-h': help,
  __cancel: (deps, request, _who, context) => cancelSync(deps, request.argv[1] ?? '', context),
  __detach: (deps, request, _who, context) => detachSync(deps, request.argv[1] ?? '', context),
};

export function noScoop(state: Readonly<AgentsState>, name: string): string {
  const id = name.startsWith('scoop:') ? name : `scoop:${name}`;
  const record =
    state.scoops[id]?.frozen !== undefined
      ? state.scoops[id]
      : Object.values(state.scoops).find(
          (candidate) => candidate.frozen && candidate.name === name
        );
  const frozen = record?.frozen ? state.frozen?.[record.frozen] : undefined;
  if (frozen)
    return `scoop ${printable(name)} is frozen with cone ${printable(frozen.name)}; thaw the cone first`;
  return `there is no scoop ${printable(name)}`.trim();
}

export function panelCaller(request: Request, who: Caller): PanelCaller {
  const agentId = who.scoop ?? (who.fromAgent ? who.cone : null);
  return { agentId, cone: who.cone, tab: agentId === null ? (request.tab ?? null) : null };
}

async function dispatch(
  deps: Deps,
  request: Request,
  who: Caller,
  context: Context
): Promise<Answer> {
  if (request.as === 'panel')
    return deps.panel
      ? deps.panel(request.argv, panelCaller(request, who), context)
      : { code: 1, out: 'panel: panels are not available in this agent\n' };
  if (request.as === 'memory')
    return deps.memory
      ? deps.memory(request.argv, who.id, context)
      : fail('memory is not available in this agent');
  if (request.as === 'gelatiere')
    return deps.gelatiere
      ? deps.gelatiere(request.argv, who.id, context, await taintsOf(deps, request, who, context))
      : fail('the gelatiere is not available in this agent');
  if (request.as === 'freezer')
    return deps.freezer
      ? deps.freezer(request.argv, who.id, context, {
          user: request.user ?? null,
          cwd: request.cwd,
        })
      : fail('the freezer is not available in this agent');
  if (request.as === 'models')
    return deps.models
      ? deps.models(request.argv, who.id, context)
      : fail('models is not available in this agent');
  const first = request.argv[0] ?? '';
  const verb = VERBS[first];
  if (verb) return verb(deps, request, who, context);
  if (request.as === 'subagent') {
    if (first === 'spawn') return spawnAsync(deps, request, who, request.argv.slice(1), context);
    return { code: 2, out: USAGE };
  }
  if (!request.argv.length) return { code: 2, out: USAGE };
  if (request.argv.includes('--async'))
    return spawnAsync(deps, request, who, request.argv, context);
  return runSync(deps, request, who, context);
}

const LASTING: Record<string, readonly string[]> = {
  memory: ['dream'],
  models: ['use'],
  freezer: ['thaw', 'import'],
};

const lasting = (request: Request): boolean =>
  LASTING[request.as]?.includes(request.argv[0] ?? '') === true;

const guestRefused = (request: Request): string =>
  `a guest's run can't use ${request.as} ${request.argv[0]}; the owner can`;

const cronLicks = (argv: readonly string[]): boolean => argv[argv.indexOf('--lick') + 1] === 'cron';

const BLOCKING = new Set([
  'wait',
  'workflow',
  'list',
  'status',
  'help',
  '--help',
  '-h',
  '__cancel',
  '__detach',
]);

export function createCli(options: CliOptions): Runner {
  const deps: Deps = {
    ...options,
    now: options.now ?? Date.now,
    sync: { pending: new Map() },
    layout: options.layout ?? LEGACY,
  };
  return {
    blocking(request) {
      if (request.as === 'panel') return true;
      const first = request.argv[0] ?? '';
      if (BLOCKING.has(first)) return true;
      return request.as === 'agent' && !VERBS[first] && !request.argv.includes('--async');
    },
    async run(request, context) {
      try {
        if (unchecked(request) || helps(request))
          return await dispatch(deps, request, anonymous(deps.agents), context);
        const lineage = await attested(deps, request, context);
        const tagged = await tagTaints(deps, lineage, context);
        const argv = expanded(request.argv);
        const lick = request.as === 'agent' && argv[0] === 'send' && argv.includes('--lick');
        await admitted(deps, request, lineage, lick && cronLicks(argv), context);
        if (lick) return await lickSend(deps, { ...request, argv }, lineage, tagged, context);
        const caller = withTags(callerOf(deps.agents, request, lineage), tagged);
        const who = withGuest(withSudo(caller, lineage), request, lineage);
        if (who.guest && lasting(request)) return fail(guestRefused(request));
        return await dispatch(deps, request, who, context);
      } catch (error) {
        return fail((error as Error).message);
      }
    },
  };
}
