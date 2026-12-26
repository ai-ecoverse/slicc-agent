import { dreams } from '@ai-ecoverse/pi-durable-extras/dream';
import { type IdleWatcher, idleWatch } from '@ai-ecoverse/pi-durable-extras/idle';
import type { Context } from '@earendil-works/chord/context';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ModelThinkingLevel } from '@earendil-works/pi-ai';
import {
  type AgentChange,
  type ConversationId,
  type DocumentReader,
  defineExtension,
  type Extension,
  type Harness,
  type JsonObject,
  type Registry,
  type TaskId,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { type AgentsState, ranked } from '../agents.ts';
import { systemTimer } from '../clock.ts';
import type { EnvRoute, EnvTargetLike } from '../kernel/env.ts';
import { McpAllowDoc } from '../mcp/allow.ts';
import type { Host } from '../memory/prompt.ts';
import { dreamFile, whoIs } from '../memory/prompt.ts';
import { USAGE } from '../memory/runtime.ts';
import type { WriteGuard } from '../memory/store.ts';
import { allowOf, mcpAllowOf, toolAllowed } from './allow.ts';
import { DREAM_ENV, dreamWraps } from './env.ts';
import { dreamFiles } from './files.ts';
import { bundleOf } from './kernel.ts';
import { dreamPin } from './pin.ts';
import { type DreamInput, type DreamKind, kbPrompt, memoryPrompt } from './prompts.ts';
import { enqueuer } from './queue.ts';
import { dreamRunner } from './runner.ts';
import { savedRows } from './saved.ts';
import { DEFAULT_DREAM_IDLE_MINUTES, dreamSettings } from './settings.ts';
import { begin, guardOf } from './start.ts';
import {
  CONE_CALLER,
  type DreamAttach,
  DreamsDoc,
  listed,
  offReason,
  queuedText,
  waits,
} from './state.ts';
import { sweepHidden } from './sweep.ts';

export const DREAM = 'slicc.dream';
export const DREAM_IDLE = 'slicc.dream-idle';
export const MEMORY_TURNS = 40;
export const KB_TURNS = 150;
export const SWEEP_MS = 5 * 60_000;
export const CODING = ['bash', 'read', 'write', 'edit'];

export type DreamOf = { cone: string; kind: DreamKind; guard: WriteGuard };

type Input = DreamInput & JsonObject;

export function dreamAgent(
  input: DreamInput,
  tools: { memory: ToolRegistration; offered: readonly ToolRegistration[]; files: Extension }
): AgentChange {
  const kb = input.kind === 'kb';
  const allow = input.allow ?? allowOf(undefined);
  return {
    ...(input.model ? { model: input.model } : {}),
    ...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel as ModelThinkingLevel } : {}),
    ...(kb ? { extensions: { add: [tools.files] } } : {}),
    tools: kb ? tools.offered.filter((tool) => toolAllowed(allow, tool.name)) : [tools.memory],
    maxTurns: kb ? KB_TURNS : MEMORY_TURNS,
    ...(kb && input.real ? { cwd: input.real } : {}),
  };
}

export function idleCone(
  state: Readonly<AgentsState>,
  conversationId: number,
  minutes: number
): string | undefined {
  const who = whoIs(state, conversationId);
  return who.kind === 'cone' && minutes > 0 ? who.id : undefined;
}

export function coneOf(host: Pick<Host, 'agents'>, caller: string | null): string {
  if (caller?.startsWith(CONE_CALLER)) return caller.slice(CONE_CALLER.length);
  return (
    (caller ? host.agents.state().scoops[caller]?.cone : undefined) ?? host.agents.activeCone()
  );
}

export function mcpAllowFor(input: DreamInput): string[] {
  return input.kind === 'kb' ? mcpAllowOf(input.allow ?? allowOf(undefined)) : [];
}

const dreamed = (harness: Harness, { cone, kind, id }: Input, context: Context): DreamOf => ({
  cone,
  kind,
  guard: guardOf(harness, id, context),
});

async function firstMessage(host: Host, input: Input, context: Context): Promise<string> {
  if (input.kind === 'kb') return kbPrompt(input);
  const { shown, text } = await dreamFile(host, input.cone, context);
  await begin(host.harness, input.id, text, context);
  return memoryPrompt(input, shown);
}

export function setupDreams(
  ready: Promise<Host>,
  text: (context: Context) => Promise<string | undefined>,
  memory: ToolRegistration,
  registry: Pick<Registry, 'snapshot'>
) {
  let attached: DreamAttach | undefined;
  const { promise: bound, resolve: attach } = Promise.withResolvers<DreamAttach>();
  let known: DocumentReader | undefined;
  void ready.then((host) => {
    known = host.harness;
  });
  const settings = async (context: Context) => dreamSettings(await text(context));
  const coding = (CodingTools.tools as readonly ToolRegistration[]).filter((tool) =>
    CODING.includes(tool.name)
  );
  const offered = () =>
    registry
      .snapshot()
      .tools()
      .map(({ tool }) => tool as ToolRegistration);
  const dreaming = dreams<Input>({
    name: DREAM,
    prompt: async ({ input }, context) => firstMessage(await ready, input, context),
    pin: (call, dream) => dreamPin(call, dream.input),
    async create(init, { input }, context) {
      const host = await ready;
      const made = await host.harness.createConversation(
        {
          ownership: { kind: 'ownerless' },
          agent: dreamAgent(input, { memory, offered: offered(), files }),
          async init(tx, id) {
            await init(tx, id);
            (await tx.doc(McpAllowDoc, id)).allow = mcpAllowFor(input);
          },
        },
        context
      );
      return made.id;
    },
  });
  let cancel: () => void = () => undefined;
  let waiting = false;
  const runningKey = async (context: Context): Promise<string | undefined> => {
    const { harness } = await ready;
    const root = await harness.commit(async (tx) => {
      const { running } = await tx.doc(DreamsDoc);
      const task = running && (await tx.task(running.task as TaskId));
      return task && task.state.status !== 'terminal' ? running.job.root : null;
    }, context);
    return root ? (await bundleOf(root)).key : undefined;
  };
  const sweep = async (context: Context): Promise<void> => {
    const { kernel } = await bound;
    cancel();
    waiting = true;
    try {
      const left = kernel?.users
        ? await sweepHidden(kernel.root, context, () => runningKey(context))
        : [];
      waiting = left.length > 0;
    } finally {
      cancel();
      if (waiting) cancel = systemTimer(() => void sweep(context).catch(() => undefined), SWEEP_MS);
    }
  };
  const { runner, next } = dreamRunner({ ready, attached: () => bound, dreaming, sweep });
  const enqueue = enqueuer({ ready, attached: () => bound, settings, next });

  const again = async (cones: readonly string[], context: Context) => {
    const doc = await (await ready).harness.snapshot(DreamsDoc, context);
    for (const cone of cones) if (waits(doc, cone)) await enqueue(cone, 'again', context);
  };

  const idle: IdleWatcher = idleWatch({
    name: DREAM_IDLE,
    async idleMs({ conversationId }, context) {
      const host = await ready;
      if (whoIs(host.agents.state(), conversationId).kind !== 'cone') return undefined;
      const { idleMinutes } = await settings(context);
      return (idleMinutes > 0 ? idleMinutes : DEFAULT_DREAM_IDLE_MINUTES) * 60_000;
    },
    async onIdle({ conversationId, first }, context) {
      const host = await ready;
      const minutes = (await settings(context)).idleMinutes;
      const cone = idleCone(host.agents.state(), conversationId, minutes);
      if (waiting) await sweep(context).catch(() => undefined);
      if (cone && first) await enqueue(cone, 'idle', context);
      else if (cone) await again([cone], context);
    },
  });

  const dreamOf = async (
    conversationId: number,
    context: Context
  ): Promise<DreamOf | undefined> => {
    const host = await ready;
    const found = await dreaming.of(host.harness, conversationId as ConversationId, context);
    return found && dreamed(host.harness, found.input, context);
  };

  const route =
    (fallback: (target: EnvTargetLike) => Promise<EnvRoute | undefined>) =>
    async (target: EnvTargetLike): Promise<EnvRoute | undefined> => {
      const reader = (target.read as DocumentReader | undefined) ?? known;
      const found =
        reader && target.conversationId !== undefined
          ? await dreaming.of(
              reader as Harness,
              target.conversationId as ConversationId,
              BACKGROUND_CONTEXT
            )
          : undefined;
      if (found?.input.kind !== 'kb') return fallback(target);
      await bound;
      const kernel = attached?.kernel;
      if (!found.input.bundle || !kernel || offReason(kernel))
        throw new Error(
          "A knowledge-base dream runs only as its own kernel user, which this SLICC can't give it."
        );
      const { bundle, cone } = found.input;
      return target.reads ? kernel.readerRoute(bundle, cone) : kernel.route(bundle);
    };

  const inputOf = async (conversationId: ConversationId, context: Context) => {
    const host = await ready;
    return (await dreaming.of(host.harness, conversationId, context))?.input;
  };
  const reads = async (conversationId: ConversationId, cwd: string, context: Context) => {
    await bound;
    return attached?.env?.({ conversationId, cwd, reads: true }, context);
  };
  const envExtension = defineExtension({
    name: DREAM_ENV,
    wraps: dreamWraps({ input: inputOf, reads }, coding),
  });
  const files = dreamFiles({ input: inputOf, reads });

  const command = async (
    argv: readonly string[],
    caller: string | null,
    context: Context
  ): Promise<{ code: number; out: string }> => {
    const host = await ready;
    if (argv[0] === 'dreams')
      return {
        code: 0,
        out:
          listed(await host.harness.snapshot(DreamsDoc, context)) +
          (await savedRows((await bound).kernel?.root, context)),
      };
    const flags = argv.slice(1);
    if (flags.some((flag) => flag !== '--all')) return { code: 2, out: USAGE };
    const cones = flags.length ? ranked(host.agents.state()) : [coneOf(host, caller)];
    const lines: string[] = [];
    for (const cone of cones) lines.push(queuedText(await enqueue(cone, 'hand', context)));
    return { code: 0, out: `${lines.join('\n')}\n` };
  };

  return {
    dreaming,
    runner,
    idle,
    tasks: [runner, idle.task],
    extension: dreaming.extension,
    envExtension,
    files,
    enqueue,
    command,
    dreamOf,
    route,
    async retry(context: Context) {
      await sweep(context).catch(() => undefined);
      await again(ranked((await ready).agents.state()), context);
    },
    attach(value: DreamAttach) {
      attached = value;
      attach(value);
    },
  };
}

export type DreamSetup = ReturnType<typeof setupDreams>;
