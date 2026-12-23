import type { Context } from '@earendil-works/chord/context';
import {
  type HookApi,
  LiveDoc,
  type ToolExecutionResult,
  type ToolHookCall,
} from '@earendil-works/pi-durable';
import { gatedRun } from '../guests/guard.ts';
import type { KernelClient } from '../kernel/client.ts';
import { descendants } from '../kernel/groups.ts';
import { boundedPs } from '../kernel/jobs.ts';
import { CALL_TAG, programOf } from '../kernel/trace.ts';

const isCut = ({ code }: { code?: string }) => code === 'interrupted' || code === 'restart_limit';
export const PIDS_TOLD = 20;

type Ps = Pick<KernelClient, 'ps'>;
type Row = Awaited<ReturnType<NonNullable<KernelClient['ps']>>>[number];
type Call = { taskId: number; callId: string };

export const callTag = ({ taskId, callId }: Call): string => `${CALL_TAG}${taskId}:${callId}`;

export function stillRunning(table: readonly Row[], calls: readonly Call[]): Row[] {
  const tags = new Set(calls.flatMap((call) => [callTag(call), `${CALL_TAG}${call.callId}`]));
  const live = table.filter((row) => row.state !== 'Z');
  const pids = new Set(
    live
      .filter((row) => (row.tags ?? [row.tag]).some((tag) => tag !== undefined && tags.has(tag)))
      .flatMap(({ pid }) => [pid, ...descendants(live, pid)])
  );
  return live.filter(({ pid }) => pids.has(pid)).sort((a, b) => a.pid - b.pid);
}

function named({ pid, argv }: Row): string {
  const program = programOf(argv ?? []);
  return program ? `${program.name} (pid ${pid})` : `pid ${pid}`;
}

function programsTold(rows: readonly Row[], again: string): string {
  const told = rows.slice(0, PIDS_TOLD);
  const more = rows.length - told.length;
  const list = [...told.map(named), ...(more ? [`${more} more`] : [])].join(', ');
  const kill = `kill ${told.map(({ pid }) => pid).join(' ')}`;
  return `These programs it started are still running: ${list}. Don't ${again} while they run. \`ps\` shows them, \`${kill}\` stops them.`;
}

export function told(tool: string, rows: readonly Row[] | undefined): string {
  if (tool === 'bash') {
    const cut = 'The agent restarted while this command ran, so its result is lost.';
    if (!rows)
      return `${cut} SLICC can't tell whether it is still running: check with \`ps\` before you start it again.`;
    return rows.length
      ? `${cut} ${programsTold(rows, 'start the command again')}`
      : `${cut} SLICC finds none of its programs running any more: it may have finished or stopped partway.`;
  }
  const cut = 'The agent restarted while this script ran, so the script stopped partway.';
  if (!rows)
    return `${cut} SLICC can't tell whether a command it started is still running: check with \`ps\` before you run the script again.`;
  return rows.length
    ? `${cut} ${programsTold(rows, 'run the script again')}`
    : `${cut} SLICC finds none of its commands running any more.`;
}

async function commandsOf(call: ToolHookCall, api: HookApi, context: Context): Promise<Call[]> {
  if (call.name === 'bash') return [{ taskId: api.taskId, callId: call.id }];
  const slots = (await api.snapshot(LiveDoc, api.conversationId, context))?.nestedTools ?? [];
  const inside = new Set<number>([api.taskId]);
  const found: Call[] = [];
  for (const { taskId, parentTaskId, callId, name } of slots) {
    if (!inside.has(parentTaskId)) continue;
    inside.add(taskId);
    if (name === 'bash') found.push({ taskId, callId });
  }
  return found;
}

export function interruptedHook(client: Ps) {
  return async (
    call: ToolHookCall,
    result: ToolExecutionResult,
    api: HookApi,
    context: Context
  ): Promise<ToolExecutionResult | undefined> => {
    if (call.parent || (call.name !== 'bash' && call.name !== 'codemode')) return undefined;
    if (!result.diagnostics?.some(isCut)) return undefined;
    if (await gatedRun(api, context)) return undefined;
    const calls = await commandsOf(call, api, context);
    if (!calls.length) return undefined;
    const table = await boundedPs(client, (message) => console.warn(message));
    const message = told(call.name, table && stillRunning(table, calls));
    return {
      ...result,
      diagnostics: result.diagnostics.map((item) => (isCut(item) ? { ...item, message } : item)),
    };
  };
}
