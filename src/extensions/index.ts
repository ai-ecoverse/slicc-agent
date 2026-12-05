import type { Context } from '@earendil-works/chord/context';
import type { Registry } from '@earendil-works/pi-durable';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { type AdaptHost, adapt, type PiFactory } from './adapt.ts';
import { extensionPackages, extensionRoots, type Problem } from './discover.ts';
import { loadEntry } from './load.ts';

export const EXTENSION_PREFIX = 'pi:';

export function extensionLick(problem: Problem, home: string) {
  const path = problem.path.startsWith(`${home}/`)
    ? `~${problem.path.slice(home.length)}`
    : problem.path;
  return {
    channel: 'fswatch' as const,
    source: `extensions:${path}`,
    title: `Pi extension problem: ${path}`,
    text: problem.message,
    body: 'The rules are in the slicc-agent README, "Pi extensions".',
    target: 'cone' as const,
    severity: 'warn' as const,
    eventId: `${path}\n${problem.message}`,
  };
}

async function factoriesOf(env: ExecutionEnv, entries: readonly string[], context: Context) {
  const factories: PiFactory[] = [];
  for (const entry of entries) {
    const loaded = await loadEntry(env, entry, context);
    if (typeof loaded.default !== 'function')
      throw new Error(`${entry} has no default export that is a function`);
    factories.push(loaded.default as PiFactory);
  }
  return factories;
}

export async function installPiExtensions(
  registry: Registry,
  host: AdaptHost,
  context: Context
): Promise<Problem[]> {
  const { packages, problems } = await extensionPackages(
    host.env,
    await extensionRoots(host.env, context),
    context
  );
  for (const found of packages) {
    const name = `${EXTENSION_PREFIX}${found.name}`;
    try {
      const adapted = await adapt(name, await factoriesOf(host.env, found.entries, context), host);
      const owners = new Map(
        registry
          .snapshot()
          .tools()
          .filter(({ extension }) => extension.name !== name)
          .map(({ extension, tool }) => [tool.name, extension.name])
      );
      const taken = adapted.tools.find((tool) => owners.has(tool.name));
      if (taken) {
        problems.push({
          path: found.dir,
          message: `tool ${taken.name} is already provided by ${owners.get(taken.name)}, so ${found.name} isn't loaded`,
        });
        continue;
      }
      registry.install(adapted.extension);
      if (adapted.unsupported.length)
        problems.push({
          path: found.dir,
          message: `${found.name} uses ${adapted.unsupported.join(', ')}, which SLICC doesn't support yet, so those do nothing`,
        });
    } catch (error) {
      problems.push({
        path: found.dir,
        message: `${found.name} isn't loaded: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
  return problems;
}
