import type { Context } from '@earendil-works/chord/context';
import {
  type ConversationId,
  type EntryId,
  type HookApi,
  LiveDoc,
  type ToolExecutionResult,
  type ToolHookCall,
} from '@earendil-works/pi-durable';
import { gatedRun } from '../guests/guard.ts';
import type { KernelClient } from '../kernel/client.ts';

export const MESSAGES_PATH = '/proc/sys/kernel/slicc_messages';
export const MESSAGES_CODE = 'kernel_messages';
export const MESSAGES_HINT = `The kernel keeps the exact reason for this error, but only until the page is reloaded. Before the page is reloaded, run \`sudo cat ${MESSAGES_PATH}\`, and tell the user what it says about this.`;
export const PROBE_MS = 2000;

const TAIL_LINES = 10;
const TAIL_CHARS = 4000;
const RECENT_RESULTS = 5;
const RECENT_ENTRIES = 20;

const FAILED = new Set<string | undefined>(['exit_code', 'tool_error']);
const WORDS =
  /(?<!Remote )\bI\/O error\b|\bInput\/output error\b|\bos error 29\b|\bNo space left on device\b/i;
const CODES = /\b(?:EIO|ENOSPC)\b/;

type Spawner = Pick<KernelClient, 'spawn'>;
type Dreams = (conversationId: ConversationId, context: Context) => Promise<boolean>;

export function storageError(text: string): boolean {
  const lines = text.slice(-TAIL_CHARS).split('\n');
  const tail = lines
    .filter((line) => line.trim())
    .slice(-TAIL_LINES)
    .join('\n');
  return WORDS.test(tail) || CODES.test(tail);
}

function failedSo({ isError, diagnostics, output }: ToolExecutionResult): boolean {
  if (!isError || !diagnostics?.some(({ code }) => FAILED.has(code))) return false;
  const text = (output ?? []).map((part) => (part.type === 'text' ? part.text : '')).join('\n');
  return storageError(text);
}

async function probed(client: Spawner, bound: number): Promise<boolean | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stalled = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), bound);
  });
  const read = async () => (await client.spawn(['test', '-e', MESSAGES_PATH], {})).exited;
  const status = await Promise.race([read().catch(() => undefined), stalled]);
  clearTimeout(timer);
  return status === 0 ? true : status === 1 ? false : undefined;
}

function messagesKept(client: Spawner, bound: number): () => Promise<boolean> {
  let known: Promise<boolean | undefined> | undefined;
  return async () => {
    known ??= probed(client, bound);
    const asked = known;
    const kept = await asked;
    if (kept === undefined && known === asked) known = undefined;
    return kept === true;
  };
}

async function toldLately(
  minEntryId: EntryId | undefined,
  api: HookApi,
  context: Context
): Promise<boolean> {
  const query = {
    order: 'descending' as const,
    ...(minEntryId === undefined ? {} : { minEntryId }),
  };
  const { items } = await api.entries(query, RECENT_ENTRIES, undefined, context);
  return items
    .filter(({ kind }) => kind === 'pi.tool-result')
    .slice(0, RECENT_RESULTS)
    .some(({ data }) =>
      (data as { diagnostics?: { code?: string }[] } | undefined)?.diagnostics?.some(
        ({ code }) => code === MESSAGES_CODE
      )
    );
}

export function kernelMessagesHook(client: Spawner, dreams: Dreams, bound = PROBE_MS) {
  const kept = messagesKept(client, bound);
  const rounds = new Map<ConversationId, string>();
  return async (
    call: ToolHookCall,
    result: ToolExecutionResult,
    api: HookApi,
    context: Context
  ): Promise<ToolExecutionResult | undefined> => {
    if (call.parent || call.name !== 'bash' || !failedSo(result)) return undefined;
    if (await gatedRun(api, context)) return undefined;
    if (await dreams(api.conversationId, context)) return undefined;
    const run = (await api.snapshot(LiveDoc, api.conversationId, context))?.run;
    if (await toldLately(run?.first, api, context)) return undefined;
    if (!(await kept())) return undefined;
    const round = `${run?.taskId}:${run?.turns}`;
    if (rounds.get(api.conversationId) === round) return undefined;
    rounds.set(api.conversationId, round);
    const hint = { severity: 'info' as const, code: MESSAGES_CODE, message: MESSAGES_HINT };
    return { ...result, diagnostics: [...(result.diagnostics ?? []), hint] };
  };
}
