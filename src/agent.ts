import type { Context } from '@earendil-works/chord/context';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Models } from '@earendil-works/pi-ai/models';
import {
  AgentDoc,
  AssistantEntry,
  type Conversation,
  type ConversationId,
  createRegistry,
  type EntryId,
  Harness,
  type HarnessOptions,
  MemoryStorage,
  type ModelRef,
  type Registry,
  type Storage,
} from '@earendil-works/pi-durable';
import { type Agents, openAgents } from './agents.ts';
import { type OwnerToolGate, ownerToolGate } from './approvals/owner-tools.ts';
import { type SudoRuns, sudoRuns } from './approvals/run.ts';
import type { Clock } from './clock.ts';
import type { Cones } from './cone.ts';
import { DREAM_FILES } from './dreams/files.ts';
import { type FilePaths, filePaths } from './files/opens.ts';
import { type GuestToolGate, guestToolGate } from './guests/guard.ts';
import { type GuestReviews, guestReviews } from './guests/review.ts';
import { type ScoopReviews, scoopReviews } from './guests/scoop.ts';
import { createReports, type Reports } from './reports.ts';
import { createTimings, type Timings } from './timings.ts';

export interface AgentOptions {
  models: Models;
  model: ModelRef;
  storage?: Storage;
  registry?: Registry;
  settings?: HarnessOptions['settings'];
  env?: HarnessOptions['env'];
  conversationCreated?: HarnessOptions['conversationCreated'];
  context?: Context;
  beforeResume?: (harness: Harness, context: Context) => Promise<unknown>;
  clock?: Clock;
  paths?: FilePaths;
}

export interface Agent extends Cones {
  readonly harness: Harness;
  readonly models: Models;
  readonly root: Conversation;
  readonly agents: Agents;
  readonly reviews: GuestReviews;
  readonly gate: GuestToolGate;
  readonly ownerGate: OwnerToolGate;
  readonly scoopReviews: ScoopReviews;
  readonly sudoRuns: SudoRuns;
  readonly reports: Reports;
  readonly timings: Timings;
  onCone(listener: (conversation: Conversation) => void | Promise<void>): () => void;
  prompt(text: string): Promise<string>;
  close(): Promise<void>;
}

interface Block {
  type: string;
  text?: string;
}

export function answerText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return (content as Block[])
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('');
}

async function prompt(root: Conversation, text: string, context: Context): Promise<string> {
  const submission = await root.submit({ type: 'input', content: text }, context);
  const settled = await submission.wait(context);
  const { answer, reason } = settled as { answer?: EntryId; reason?: string };
  if (answer === undefined) throw new Error(`unanswered: ${reason}`);
  const entry = await root.commit((tx) => tx.entry(AssistantEntry, answer), context);
  return answerText(entry?.model?.[0]?.content);
}

export const SLICC_ATTRIBUTION = { name: 'SLICC', url: 'https://www.sliccy.com' };
const IDENTITY = { attribution: SLICC_ATTRIBUTION };
function clocked(clock: Clock): Pick<HarnessOptions, 'now' | 'setTimer'> {
  return {
    now: () => clock.now(),
    setTimer: (callback, delayMs) => clock.setTimer(callback, delayMs),
  };
}

const everybody = (registry: Registry) =>
  registry
    .snapshot()
    .installed()
    .filter(({ name }) => name !== DREAM_FILES);

function settingsOf(settings: HarnessOptions['settings'], registry: Registry) {
  const given = typeof settings === 'function' ? settings() : settings;
  return { ...given, extensions: given?.extensions ?? everybody(registry) };
}

const envIn =
  (harness: Harness, env: HarnessOptions['env']): Parameters<FilePaths['bind']>[0] =>
  async (conversationId, context) => {
    const cwd = (await harness.snapshot(AgentDoc, conversationId, context))?.cwd;
    return env?.({ conversationId, ...(cwd === undefined ? {} : { cwd }), read: harness }, context);
  };

export async function openAgent(options: AgentOptions): Promise<Agent> {
  const context = options.context ?? BACKGROUND_CONTEXT;
  const registry = options.registry ?? createRegistry();
  let opened: Harness | undefined;
  const paths = options.paths ?? filePaths();
  if (!options.paths) registry.install(paths.extension);
  const gate = guestToolGate(() => opened);
  registry.install(gate.extension);
  const ownerGate = ownerToolGate(() => opened);
  registry.install(ownerGate.extension);
  const reviews = guestReviews();
  registry.install(reviews.extension);
  const scooped = scoopReviews();
  registry.install(scooped.extension);
  const runs = sudoRuns();
  registry.install(runs.extension);
  const reports = createReports();
  const timings = createTimings({
    onError: (error) => reports.record({ kind: 'listener_error', error }),
  });
  const harness = await Harness.open(
    options.storage ?? new MemoryStorage(),
    {
      models: options.models,
      registry,
      identity: IDENTITY,
      settings: () => settingsOf(options.settings, registry),
      onReport: (report) => reports.record(report),
      telemetry: timings.telemetry,
      ...(options.clock ? clocked(options.clock) : {}),
      ...(options.env ? { env: options.env } : {}),
      ...(options.conversationCreated ? { conversationCreated: options.conversationCreated } : {}),
    },
    context
  );
  opened = harness;
  paths.bind(envIn(harness, options.env));
  const root = await harness.root(context, { agent: { model: options.model } });
  const agents = await openAgents(harness, root, context, (note) =>
    reports.record({
      kind: 'extension_error',
      extension: 'slicc.agents',
      conversationId: note.conversation as ConversationId,
      error: new Error(note.message),
    })
  );
  await options.beforeResume?.(harness, context);
  harness.resume();
  return {
    harness,
    models: options.models,
    root,
    agents,
    reviews,
    gate,
    ownerGate,
    scoopReviews: scooped,
    sudoRuns: runs,
    reports,
    timings,
    cone: () => agents.cone(),
    switchCone: (conversation, switching) => agents.switchCone(conversation, switching),
    onCone: (listener) => agents.onCone(listener),
    prompt: (text) => prompt(agents.cone(), text, context),
    close: () => harness.close(context),
  };
}
