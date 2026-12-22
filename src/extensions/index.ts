import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import {
  defineDoc,
  defineExtension,
  type Harness,
  type Registry,
} from '@earendil-works/pi-durable';
import type { Approvals } from '../approvals/index.ts';
import {
  type Approval,
  type DecidedBy,
  type ExtensionApproval,
  type ExtensionDetail,
  personal,
} from '../approvals/record.ts';
import { boundedDeltas } from '../checkpoints.ts';
import { DREAM_FILES } from '../dreams/files.ts';
import type { PlaceTrust } from '../files/places.ts';
import type { Licks } from '../licks/index.ts';
import { type AdaptHost, adapt, type PiFactory } from './adapt.ts';
import { extensionPackages, extensionRoots, type Problem } from './discover.ts';
import { importPrepared, type Prepared, prepare, type Registers } from './load.ts';

export const EXTENSION_PREFIX = 'pi:';
export const NEVER = 8.64e15;
export const EXTENSION_CHANGED = 'The package changed, or it is no longer installed.';

export type Pin = {
  name: string;
  version: string;
  integrity: string;
  approval: string;
  by: DecidedBy;
  at: number;
};

type Pins = { approved: Pin[]; denied: Pin[] };

export const PiExtensionsDoc = defineDoc<Pins>({
  kind: 'slicc.pi-extensions',
  checkpointWhen: boundedDeltas,
  version: 1,
  scope: 'session',
  initial: () => ({ approved: [], denied: [] }),
});

export interface ExtensionsHost {
  harness: Pick<Harness, 'commit' | 'snapshot'>;
  approvals: Pick<Approvals, 'state' | 'request' | 'settled' | 'withdraw'>;
  licks: Pick<Licks, 'deliver'>;
  marks: PlaceTrust['marks'];
  agentId: string;
  home: string;
  now?: () => number;
}

export interface PiExtensions {
  activate(harness: Pick<Harness, 'snapshot'>, context: Context): Promise<void>;
  attach(host: ExtensionsHost): Promise<void>;
}

export function extensionLick(problem: Problem, home: string) {
  const path = problem.path.startsWith(`${home}/`)
    ? `~${problem.path.slice(home.length)}`
    : problem.path;
  return {
    channel: 'fswatch' as const,
    source: `extensions:${path}`,
    title: `Pi extension ${problem.loaded ? 'loaded' : 'problem'}: ${path}`,
    text: problem.message,
    body: 'The rules are in the slicc-agent README, "Pi extensions".',
    target: 'cone' as const,
    ...(problem.loaded ? {} : { severity: 'warn' as const }),
    eventId: `${path}\n${problem.message}`,
  };
}

export function registersText({ tools, events, apis }: Registers): string {
  const parts = [
    ...(tools.length ? [`tools ${tools.join(', ')}`] : []),
    ...(events.length ? [`events ${events.join(', ')}`] : []),
    ...(apis.length ? [`APIs ${apis.join(', ')}`] : []),
  ];
  return parts.length ? parts.join('; ') : 'no tools, events or APIs';
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function detailOf(prepared: Prepared): ExtensionDetail {
  return {
    name: prepared.name,
    version: prepared.version,
    dir: prepared.dir,
    integrity: prepared.integrity,
    files: [`${prepared.dir}/package.json`, ...prepared.modules.keys()],
    registers: registersText(prepared.registers),
  };
}

const same = (prepared: Prepared, item: { name: string; integrity: string }) =>
  item.name === prepared.name && item.integrity === prepared.integrity;

async function activated(registry: Registry, prepared: Prepared, host: AdaptHost) {
  const name = `${EXTENSION_PREFIX}${prepared.name}`;
  const factories = (await importPrepared(prepared)).map((value, at) => {
    if (typeof value !== 'function')
      throw new Error(`${prepared.entries[at]} has no default export that is a function`);
    return value as PiFactory;
  });
  const adapted = await adapt(name, factories, host);
  const owners = new Map(
    registry
      .snapshot()
      .tools()
      .filter(({ extension }) => extension.name !== name && extension.name !== DREAM_FILES)
      .map(({ extension, tool }) => [tool.name, extension.name])
  );
  const taken = adapted.tools.find((tool) => owners.has(tool.name));
  if (taken) throw new Error(`tool ${taken.name} is already provided by ${owners.get(taken.name)}`);
  registry.install(adapted.extension);
  return { tools: adapted.tools.map((tool) => tool.name), unsupported: adapted.unsupported };
}

export async function setupPiExtensions(
  registry: Registry,
  adaptHost: AdaptHost,
  context: Context
): Promise<PiExtensions> {
  const { env } = adaptHost;
  const found = await extensionPackages(env, await extensionRoots(env, context), context);
  const problems = found.problems;
  const candidates: Prepared[] = [];
  for (const source of found.packages)
    try {
      candidates.push(await prepare(env, source, context));
      registry.install(defineExtension({ name: `${EXTENSION_PREFIX}${source.name}` }));
    } catch (error) {
      problems.push({
        path: source.dir,
        message: `${source.name} isn't loaded: ${messageOf(error)}`,
      });
    }
  const pinned = new Set<string>();
  const activation = async (prepared: Prepared, announce = false): Promise<Problem[]> => {
    pinned.add(prepared.name);
    try {
      const { tools, unsupported } = await activated(registry, prepared, adaptHost);
      const gaps = unsupported.length
        ? `${prepared.name} uses ${unsupported.join(', ')}, which SLICC doesn't support yet, so those do nothing.`
        : '';
      const loaded = `The owner approved ${prepared.name}@${prepared.version}, so it is loaded now, with ${tools.length ? `the tools ${tools.join(', ')}` : 'no tools'}.`;
      if (announce)
        return [
          { path: prepared.dir, message: [loaded, gaps].filter(Boolean).join(' '), loaded: !gaps },
        ];
      return gaps ? [{ path: prepared.dir, message: gaps }] : [];
    } catch (error) {
      return [
        { path: prepared.dir, message: `${prepared.name} isn't loaded: ${messageOf(error)}` },
      ];
    }
  };
  return {
    async activate(harness, using) {
      const pins = (await harness.snapshot(PiExtensionsDoc, using))?.approved ?? [];
      for (const prepared of candidates)
        if (pins.some((pin) => same(prepared, pin))) problems.push(...(await activation(prepared)));
    },
    async attach(host) {
      const now = host.now ?? Date.now;
      const deliver = async (problem: Problem) => {
        const taints = await host.marks(problem.path, BACKGROUND_CONTEXT);
        const marked = taints.length ? { taints, followUp: true } : {};
        await host.licks.deliver(
          { ...extensionLick(problem, host.home), ...marked },
          BACKGROUND_CONTEXT
        );
      };
      const denied =
        (await host.harness.snapshot(PiExtensionsDoc, BACKGROUND_CONTEXT))?.denied ?? [];
      const waiting = candidates.filter(
        (prepared) => !pinned.has(prepared.name) && !denied.some((pin) => same(prepared, pin))
      );
      const pending = (host.approvals.state.value as Approval[]).filter(
        (item): item is ExtensionApproval => item.kind === 'extension' && item.state === 'pending'
      );
      for (const item of pending)
        if (!waiting.some((prepared) => same(prepared, item.detail)))
          await host.approvals.withdraw(item.id, EXTENSION_CHANGED, BACKGROUND_CONTEXT);
      const decided = async (prepared: Prepared, item: Approval) => {
        if (item.state !== 'approved' && item.state !== 'rejected') return;
        if (!personal(item.decidedBy as DecidedBy)) return;
        const list: keyof Pins = item.state === 'approved' ? 'approved' : 'denied';
        const pin = {
          name: prepared.name,
          version: prepared.version,
          integrity: prepared.integrity,
          approval: item.id,
          by: item.decidedBy as DecidedBy,
          at: item.decidedAt ?? now(),
        };
        await host.harness.commit(async (tx) => {
          const doc = await tx.doc(PiExtensionsDoc);
          doc.approved = doc.approved.filter((kept) => kept.name !== pin.name);
          doc.denied = doc.denied.filter((kept) => kept.name !== pin.name);
          doc[list] = [...doc[list], pin];
        }, BACKGROUND_CONTEXT);
        if (list === 'denied')
          return deliver({
            path: prepared.dir,
            message: `The owner denied ${prepared.name}@${prepared.version} (sha256 ${prepared.integrity.slice(0, 12)}), so it isn't loaded, and SLICC doesn't ask again until the package changes.`,
          });
        for (const problem of await activation(prepared, true)) await deliver(problem);
      };
      for (const prepared of waiting) {
        const asked =
          pending.find((item) => same(prepared, item.detail)) ??
          (await host.approvals.request(
            {
              kind: 'extension',
              agentId: host.agentId,
              requester: { kind: 'agent', name: 'SLICC', agentId: host.agentId },
              tier: 'user',
              detail: detailOf(prepared),
              expiresAt: NEVER,
            },
            BACKGROUND_CONTEXT
          ));
        problems.push({
          path: prepared.dir,
          message: `${prepared.name}@${prepared.version} (sha256 ${prepared.integrity.slice(0, 12)}) isn't loaded until the owner approves it in Approvals. Found in its code: ${registersText(prepared.registers)}`,
        });
        void host.approvals
          .settled(asked.id, BACKGROUND_CONTEXT)
          .then((item) => decided(prepared, item))
          .catch(() => undefined);
      }
      for (const problem of problems) void deliver(problem).catch(() => undefined);
    },
  };
}
