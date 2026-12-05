import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ApprovalDecision } from '../approvals/record.ts';
import type { SendAttachment } from '../attachments.ts';
import type { AgentConnection } from '../client.ts';
import { NO_APPROVALS, VIEW_ONLY } from '../readonly.ts';
import type { VaultState } from '../secrets/vault.ts';
import type {
  AgentsSummary,
  Delivered,
  InventorySnapshot,
  InventoryState,
  SendMode,
} from '../services.ts';
import type { State } from '../state.ts';
import { type LinkApproval, pendingApprovals } from './approvals.ts';
import type { RemoteEvent } from './events.ts';
import type { AgentRemote, RemoteBatch, RemoteOpened } from './host.ts';
import { conesOf, narrowInventory, type RemoteCones } from './inventory.ts';

export type { LinkApproval } from './approvals.ts';
export type { RemoteEvent } from './events.ts';
export type { RemoteCone, RemoteCones } from './inventory.ts';

export const POLL_MS = 25000;

export interface RemoteOptions {
  agent?: () => string | null;
  device?: string;
}

export interface RemoteControl {
  prompt(request: {
    text: string;
    whenBusy?: SendMode;
    thinking?: boolean;
    attachments?: SendAttachment[];
  }): Promise<{ delivered: Delivered; events: AsyncIterable<RemoteEvent> }>;
  watch(request?: { since?: string | null; thinking?: boolean; busy?: boolean }): Promise<{
    head: string;
    gap?: true;
    busy?: boolean;
    history: string | null;
    events: AsyncIterable<RemoteEvent>;
  }>;
  history(request: {
    before: string | null;
    limit?: number;
    thinking?: boolean;
  }): Promise<{ events: RemoteEvent[]; before: string | null; more: boolean }>;
  abort(): Promise<{ aborted: boolean }>;
  inventory(request?: {
    watch?: boolean;
  }): Promise<{ snapshot: InventorySnapshot; events?: AsyncIterable<InventorySnapshot> }>;
  cones(): Promise<RemoteCones>;
  approvals(request?: {
    watch?: boolean;
  }): Promise<{ approvals: LinkApproval[]; events?: AsyncIterable<LinkApproval[]> }>;
  decide(request: {
    id: string;
    answer: ApprovalDecision;
    reason?: string | null;
  }): Promise<{ ok: true }>;
}

function failure(code: string, message: string): Error {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

function opened(result: RemoteOpened): Extract<RemoteOpened, { ok: true }> {
  if (!result.ok) throw failure(result.code, result.message);
  return result;
}

type Replica = { readonly value: VaultState; readonly live?: boolean };

function current(stamp: NonNullable<RemoteBatch['vault']>, replica: Replica | undefined): boolean {
  return (
    replica?.live === true &&
    replica.value.version === stamp.version &&
    replica.value.needed === stamp.needed
  );
}

function events(
  remote: AgentRemote,
  stream: string,
  vault: Replica | undefined
): AsyncIterable<RemoteEvent> {
  return {
    [Symbol.asyncIterator]() {
      let batch: RemoteBatch = { events: [], done: false };
      let at = 0;
      let done = false;
      let closed = false;
      const close = async () => {
        if (closed) return;
        closed = true;
        await remote.close(stream, BACKGROUND_CONTEXT).catch(() => undefined);
      };
      return {
        async next(): Promise<IteratorResult<RemoteEvent>> {
          while (at >= batch.events.length && !done && !closed) {
            batch = await remote.next(stream, POLL_MS, BACKGROUND_CONTEXT);
            at = 0;
            done = batch.done;
          }
          const value = batch.events[at];
          const held = batch.held?.[at];
          at += 1;
          const stale = held && batch.vault && !current(batch.vault, vault);
          if (value) return { value: stale ? held : value, done: false };
          await close();
          return { value: undefined, done: true };
        },
        async return(): Promise<IteratorResult<RemoteEvent>> {
          await close();
          return { value: undefined, done: true };
        },
      };
    },
  };
}

function settled<T>(
  sources: readonly Pick<State<unknown>, 'subscribe'>[],
  compute: () => T | undefined
): Promise<T> {
  const now = compute();
  if (now !== undefined) return Promise.resolve(now);
  return new Promise((resolve) => {
    let done = false;
    const offs: (() => void)[] = [];
    const look = () => {
      if (done) return;
      const value = compute();
      if (value === undefined) return;
      done = true;
      for (const off of offs.splice(0)) off();
      resolve(value);
    };
    for (const source of sources) offs.push(source.subscribe(look));
    if (done) for (const off of offs.splice(0)) off();
    else look();
  });
}

const coneIds = (ids: string[]) => ids.sort().join('\n');

function agreed(
  state: InventoryState | undefined,
  summary: AgentsSummary | undefined
): RemoteCones | undefined {
  if (!state?.seq || !Array.isArray(summary?.agents)) return undefined;
  const rows = state.agents.filter((row) => row.kind === 'cone').map((row) => row.id);
  const named = summary.agents.filter((row) => row.kind === 'cone').map((row) => row.id);
  if (state.active !== summary.active || !rows.includes(state.active)) return undefined;
  if (coneIds(rows) !== coneIds(named)) return undefined;
  return conesOf(state, summary);
}

function following<T>(
  sources: readonly Pick<State<unknown>, 'subscribe'>[],
  compute: () => T | undefined,
  key: (value: T) => string,
  first: T
): AsyncIterable<T> {
  return {
    [Symbol.asyncIterator]() {
      let last = key(first);
      let latest: T | undefined;
      let wake: (() => void) | undefined;
      let closed = false;
      const look = () => {
        const next = compute();
        if (next === undefined) return;
        const seen = key(next);
        if (seen === last) return;
        last = seen;
        latest = next;
        wake?.();
      };
      const offs = sources.map((source) => source.subscribe(look));
      const close = () => {
        closed = true;
        for (const off of offs) off();
        wake?.();
      };
      return {
        async next(): Promise<IteratorResult<T>> {
          while (latest === undefined && !closed)
            await new Promise<void>((resolve) => (wake = resolve));
          wake = undefined;
          const value = latest;
          latest = undefined;
          return value === undefined ? { value: undefined, done: true } : { value, done: false };
        },
        async return(): Promise<IteratorResult<T>> {
          close();
          return { value: undefined, done: true };
        },
      };
    },
  };
}

export function remoteControl(
  connection: Pick<AgentConnection, 'remote'> &
    Pick<Partial<AgentConnection>, 'inventory' | 'approvals' | 'agents' | 'readOnly' | 'vault'>,
  options: RemoteOptions = {}
): RemoteControl {
  const remote = connection.remote;
  const agent = () => options.agent?.() ?? null;
  const need = (): AgentRemote => {
    if (!remote) throw failure('ENOSYS', 'this agent has no remote control');
    return remote;
  };
  return {
    async prompt({ text, whenBusy = 'followUp', thinking = false, attachments }) {
      const service = need();
      const request = {
        agentId: agent(),
        text,
        whenBusy,
        thinking,
        ...(attachments?.length ? { attachments } : {}),
      };
      const result = opened(await service.prompt(request, BACKGROUND_CONTEXT));
      return {
        delivered: result.delivered as Delivered,
        events: events(service, result.stream, connection.vault),
      };
    },
    async watch({ since = null, thinking = false, busy = false } = {}) {
      const service = need();
      const request = { agentId: agent(), since, thinking, ...(busy ? { busy: true } : {}) };
      const result = opened(await service.watch(request, BACKGROUND_CONTEXT));
      return {
        head: result.head ?? '',
        ...(result.gap ? { gap: true as const } : {}),
        ...(typeof result.busy === 'boolean' ? { busy: result.busy } : {}),
        history: result.history ?? null,
        events: events(service, result.stream, connection.vault),
      };
    },
    async history({ before, limit, thinking = false }) {
      const service = need();
      const request = {
        agentId: agent(),
        before,
        thinking,
        ...(limit === undefined ? {} : { limit }),
      };
      const result = await service.history(request, BACKGROUND_CONTEXT);
      if (!result.ok) throw failure(result.code, result.message);
      return { events: result.events, before: result.before, more: result.more };
    },
    async abort() {
      try {
        return await need().abort(agent(), BACKGROUND_CONTEXT);
      } catch (error) {
        const { code, message } = error as { code?: unknown; message?: string };
        if (code === 'ENOENT') throw failure(code, message ?? '');
        throw error;
      }
    },
    async inventory({ watch = false } = {}) {
      const state = connection.inventory;
      if (!state) throw failure('EOPNOTSUPP', 'this agent has no inventory');
      const ready = await settled([state], () => (state.value?.seq ? state.value : undefined));
      const snapshot = narrowInventory(ready, agent());
      if (!watch) return { snapshot };
      const compute = () => (state.value?.seq ? narrowInventory(state.value, agent()) : undefined);
      const key = (next: InventorySnapshot) => JSON.stringify(next.agents);
      return { snapshot, events: following([state], compute, key, snapshot) };
    },
    async cones() {
      const { inventory, agents } = connection;
      if (!inventory || !agents) throw failure('EOPNOTSUPP', 'this agent has no inventory');
      return settled([inventory, agents], () => agreed(inventory.value, agents.value));
    },
    async approvals({ watch = false } = {}) {
      const items = connection.approvals;
      if (!items) throw failure('EOPNOTSUPP', NO_APPROVALS);
      const agents = connection.agents;
      const compute = () => pendingApprovals(items.value, agents?.value);
      const approvals = compute();
      if (!watch) return { approvals };
      const sources = agents ? [items, agents] : [items];
      return { approvals, events: following(sources, compute, JSON.stringify, approvals) };
    },
    async decide({ id, answer, reason = null }) {
      const request = { id, answer, reason, device: options.device ?? null };
      const service = need();
      if (connection.readOnly) throw failure('EACCES', VIEW_ONLY);
      if (typeof service.decide !== 'function') throw failure('EOPNOTSUPP', NO_APPROVALS);
      const result = await service.decide(request, BACKGROUND_CONTEXT);
      if (!result.ok) throw failure(result.code, result.message);
      return { ok: true };
    },
  };
}
