import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { EntryId, Harness } from '@earendil-works/pi-durable';
import type { Agents } from '../agents.ts';
import type { Licks } from '../licks/licks.ts';
import { targetOf } from './bridge.ts';
import type { SprinklesRuntime } from './index.ts';
import { describe, SprinklesDoc } from './sprinkles.ts';

export const DIP_STATE_BYTES = 64 * 1024;
export const DIP_STATES = 200;
export const NO_DIP_FILES =
  'A dip can only lick and keep state. For files or cgi-bin, make it a sprinkle in /home/sprinkles.';

export interface DipRef {
  agentId: string;
  entry: number;
  index: number;
}

export interface DipPayload {
  action: string;
  data: JsonValue | null;
}

const DIP_ID = /^dip:([^/]+)\/e([1-9][0-9]{0,14})\/(0|[1-9][0-9]{0,3})$/;
const OPENS = /^(?:[ \t]*(?:>|(?:[-*+]|[0-9]{1,9}[.)])(?=[ \t])))*[ \t]*(`{3,}|~{3,})(.*)$/;
const CLOSES = /^[ \t]*(?:>[ \t]*)*(`{3,}|~{3,})[ \t]*$/;
const STOPPED = new Set(['aborted', 'error']);

export function dipRef(id: string): DipRef | undefined {
  const match = DIP_ID.exec(id);
  if (!match) return undefined;
  return { agentId: match[1] as string, entry: Number(match[2]), index: Number(match[3]) };
}

export function dipId(ref: DipRef): string {
  return `dip:${ref.agentId}/e${ref.entry}/${ref.index}`;
}

export interface ShtmlBlock {
  html: string;
  closed: boolean;
}

export function shtmlBlocks(text: string): ShtmlBlock[] {
  const blocks: ShtmlBlock[] = [];
  let open: { fence: string; shtml: boolean; lines: string[] } | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (open) {
      const [, fence = ''] = CLOSES.exec(line) ?? [];
      if (fence[0] === open.fence[0] && fence.length >= open.fence.length) {
        if (open.shtml) blocks.push({ html: open.lines.join('\n'), closed: true });
        open = undefined;
      } else open.lines.push(line);
      continue;
    }
    const [, fence = '', info = ''] = OPENS.exec(line) ?? [];
    if (fence && !(fence[0] === '`' && info.includes('`')))
      open = { fence, shtml: info.trim().split(/[ \t]/)[0] === 'shtml', lines: [] };
  }
  if (open?.shtml) blocks.push({ html: open.lines.join('\n'), closed: false });
  return blocks;
}

function textsOf(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) =>
    block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []
  );
}

function oldest(keys: readonly string[]): string[] {
  return keys
    .flatMap((key) => {
      const ref = dipRef(key);
      return ref ? [{ key, ref }] : [];
    })
    .sort((a, b) => a.ref.entry - b.ref.entry || a.ref.index - b.ref.index)
    .map((item) => item.key);
}

export interface DipBridgeOptions {
  harness: Harness;
  agents: Agents;
  licks: Licks;
  owner(agentId: string): string | undefined;
}

export type DipBridge = ReturnType<typeof dipBridge>;

export function withDips(runtime: SprinklesRuntime, dips: DipBridge): SprinklesRuntime {
  return {
    ...runtime,
    send(id, payload, using) {
      const dip = dipRef(id);
      return dip ? dips.send(dip, payload, using) : runtime.send(id, payload, using);
    },
    call(id, method, args, using) {
      const dip = dipRef(id);
      return dip ? dips.call(dip, method, args, using) : runtime.call(id, method, args, using);
    },
  };
}

export function dipBridge(options: DipBridgeOptions) {
  const { harness, agents, licks } = options;
  const blockOf = async (ref: DipRef, using: Context): Promise<string | undefined> => {
    const conversation = await agents.conversation(ref.agentId, using);
    if (!conversation) return undefined;
    const at = ref.entry as EntryId;
    const page = await conversation.entries(
      { minEntryId: at, maxEntryId: at },
      1,
      undefined,
      using
    );
    const entry = page.items[0];
    const model = entry?.model?.[0];
    if (!entry || !model || Number(entry.id) !== ref.entry) return undefined;
    const said =
      entry.kind === 'pi.assistant' || (entry.kind === 'slicc.v6' && model.role === 'assistant');
    if (!said || STOPPED.has(String((model as { stopReason?: unknown }).stopReason)))
      return undefined;
    const block = textsOf(model.content).flatMap(shtmlBlocks)[ref.index];
    return block?.closed ? block.html : undefined;
  };
  return {
    async send(ref: DipRef, payload: DipPayload, using: Context): Promise<{ delivered: boolean }> {
      const owner = options.owner(ref.agentId);
      const html = owner ? await blockOf(ref, using) : undefined;
      if (!owner || html === undefined) return { delivered: false };
      await licks.deliver(
        {
          channel: 'sprinkle',
          source: `dip:e${ref.entry}/${ref.index}`,
          title: describe('Dip', html).title,
          text: payload.action || '(no action)',
          ...(payload.data === null ? {} : { body: JSON.stringify(payload.data, null, 2) }),
          target: targetOf(owner),
        },
        using
      );
      return { delivered: true };
    },
    async call(
      ref: DipRef,
      method: string,
      args: readonly unknown[],
      using: Context
    ): Promise<JsonValue> {
      if (method !== 'getState' && method !== 'setState') throw new Error(NO_DIP_FILES);
      const id = dipId(ref);
      if ((await blockOf(ref, using)) === undefined) throw new Error(`there is no dip ${id}`);
      if (method === 'getState')
        return (await harness.snapshot(SprinklesDoc, using))?.state[id] ?? null;
      const value = (args[0] ?? null) as JsonValue;
      if (new TextEncoder().encode(JSON.stringify(value)).length > DIP_STATE_BYTES)
        throw new Error(`A dip keeps at most ${DIP_STATE_BYTES / 1024} KB of state.`);
      await harness.commit(async (tx) => {
        const { state } = await tx.doc(SprinklesDoc);
        if (value === null) delete state[id];
        else state[id] = value;
        const dips = oldest(Object.keys(state));
        for (const old of dips.slice(0, Math.max(0, dips.length - DIP_STATES))) delete state[old];
      }, using);
      return null;
    },
  };
}
