import type { Context } from '@earendil-works/chord/context';
import {
  defineExtension,
  type Extension,
  type Registry,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import { coneCompaction } from '../compaction.ts';
import { setupDreams } from '../dreams/index.ts';
import type { DreamAttach } from '../dreams/state.ts';
import type { EnvRoute, EnvTargetLike } from '../kernel/env.ts';
import { displayError } from '../secrets/projection.ts';
import { scrubText } from '../secrets/scrub.ts';
import {
  compactionHook,
  extractTask,
  idleTask,
  retryOwed,
  scheduler,
  settingsReader,
  settingsText,
  watchCones,
} from './extract.ts';
import { contextSection, type Host, memorySection, memoryWriteTool } from './prompt.ts';
import { attachMemory, type MemoryAttach, type MemoryRuntime } from './runtime.ts';

export { MEMORY_WRITE, whoIs } from './prompt.ts';
export type { MemoryAttach, MemoryDraft, MemoryRuntime } from './runtime.ts';
export { USAGE } from './runtime.ts';

export interface MemorySetup {
  extension: Extension;
  tools: readonly ToolRegistration[];
  extract(conversation: number, tail: number, context: Context, cone?: string): Promise<boolean>;
  dreams(conversationId: number, context: Context): Promise<boolean>;
  route(people: Routes | undefined): (target: EnvTargetLike) => Promise<EnvRoute | undefined>;
  attach(
    options: MemoryAttach & { dreams?: DreamAttach },
    context: Context
  ): Promise<MemoryRuntime>;
}

export const DREAM_VERBS = new Set(['dream', 'dreams']);

export type Routes = { route(target: EnvTargetLike): Promise<EnvRoute | undefined> };

export const routed = (people: Routes | undefined) => async (target: EnvTargetLike) =>
  people ? people.route(target) : undefined;

export function setupMemory(registry: Registry): MemorySetup {
  let connect: (host: Host) => void = () => undefined;
  const ready = new Promise<Host>((resolve) => {
    connect = resolve;
  });
  const tool = memoryWriteTool(ready);
  const settings = settingsReader(ready);
  const task = extractTask(ready, settings);
  const schedule = scheduler(ready, task, settings);
  const idle = idleTask(ready, schedule, settings);
  const compaction = coneCompaction(ready, settingsText(ready));
  const dreaming = setupDreams(ready, settingsText(ready), tool, registry);
  const extension = defineExtension({
    name: 'slicc-memory',
    sections: [contextSection(ready), memorySection(ready)],
    tools: [tool],
    tasks: [task, idle.task, ...dreaming.tasks],
    hooks: [compactionHook(schedule)],
  });
  registry.install(extension);
  registry.install(compaction.extension);
  registry.install(dreaming.extension);
  registry.install(dreaming.envExtension);
  registry.install(dreaming.files);
  return {
    extension,
    tools: [tool],
    extract: schedule,
    dreams: async (conversationId, context) =>
      (await dreaming.dreamOf(conversationId, context)) !== undefined,
    route: (people) => dreaming.route(routed(people)),
    async attach({ dreams, ...options }, context) {
      const runtime = await attachMemory(
        options,
        (host) => connect({ ...host, dreamOf: dreaming.dreamOf }),
        context
      );
      dreaming.attach({ ...dreams, trust: options.trust });
      const host = await ready;
      const stop = watchCones(host, [idle, compaction, dreaming.idle], context);
      void retryOwed(host, schedule, context).catch(() => undefined);
      void dreaming.retry(context).catch(() => undefined);
      return {
        ...runtime,
        async command(argv, caller, using) {
          if (!DREAM_VERBS.has(argv[0] ?? '')) return runtime.command(argv, caller, using);
          try {
            const result = await dreaming.command(argv, caller, using);
            return { ...result, out: await scrubText(result.out, { signal: using.abortSignal }) };
          } catch (error) {
            return { code: 1, out: `${(await displayError(error)).message}\n` };
          }
        },
        async close(using) {
          stop();
          await runtime.close(using);
        },
      };
    },
  };
}
