import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { ToolResultMessage } from '@earendil-works/pi-ai';
import {
  defineExtension,
  defineTool,
  type Extension,
  hook,
  type JsonObject,
  section,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolRegistration,
  ToolTask,
} from '@earendil-works/pi-durable';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { shellWord } from '../approvals/words.ts';
import { callNested } from '../codemode/index.ts';

type Content = ToolResultMessage['content'];

export interface PiToolResult {
  content: Content;
  details?: unknown;
  isError?: boolean;
}

export interface PiTool {
  name: string;
  description: string;
  parameters: object;
  promptSnippet?: string;
  promptGuidelines?: string[];
  executionMode?: 'sequential' | 'parallel';
  prepareArguments?(args: unknown): unknown;
  execute(
    toolCallId: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: ((update: PiToolResult) => void) | undefined,
    ctx: PiContext
  ): Promise<PiToolResult>;
}

export interface PiContext {
  cwd: string;
  hasUI: false;
  ui: Record<string, (...args: unknown[]) => unknown>;
  signal: AbortSignal | undefined;
  isIdle(): boolean;
  abort(): void;
  hasPendingMessages(): boolean;
  getSystemPrompt(): string;
}

type Handler = (event: Record<string, unknown>, ctx: PiContext) => unknown;

export type PiFactory = (pi: Record<string, unknown>) => unknown;

export interface AdaptHost {
  env: ExecutionEnv;
  cwd: string;
}

export interface Adapted {
  extension: Extension;
  tools: ToolRegistration[];
  unsupported: string[];
}

const SUPPORTED = new Set(['tool_call', 'tool_result']);

export const EXEC_OUTSIDE =
  "pi.exec runs a command only inside one of the extension's own tool calls, so the tool gates review it like any other call. When several run at once, pass the tool's signal.";

type Call = { api: ToolExecutionApi; context: Context; signal: AbortSignal | undefined };

type ExecOptions = { cwd?: string; signal?: AbortSignal };

type Running = { calls: Set<Call>; hooks: number };

function caller(running: Running, signal: AbortSignal | undefined): Call | undefined {
  const calls = [...running.calls];
  return (
    (signal && calls.find((call) => call.signal === signal)) ||
    (calls.length === 1 && running.hooks === 0 ? calls[0] : undefined)
  );
}

async function inHook<T>(running: Running, run: () => Promise<T>): Promise<T> {
  running.hooks++;
  try {
    return await run();
  } finally {
    running.hooks--;
  }
}

async function gatedExec(running: Running, command: string, args: string[], options: ExecOptions) {
  const call = caller(running, options.signal);
  if (!call) return { stdout: '', stderr: EXEC_OUTSIDE, code: 1, killed: false };
  const line = [command, ...args].map(shellWord).join(' ');
  try {
    const out = await callNested(
      'bash',
      { command: options.cwd ? `cd ${shellWord(options.cwd)} && ${line}` : line },
      call.api,
      call.context
    );
    const shell = out as { output?: unknown; exit_code?: unknown };
    return typeof shell.output === 'string'
      ? { stdout: shell.output, stderr: '', code: Number(shell.exit_code), killed: false }
      : { stdout: String(out), stderr: '', code: 0, killed: false };
  } catch (error) {
    const stderr = error instanceof Error ? error.message : String(error);
    return { stdout: '', stderr, code: 1, killed: call.signal?.aborted === true };
  }
}

const ui = new Proxy({} as PiContext['ui'], { get: () => () => undefined });

function piContext(cwd: string, signal: AbortSignal | undefined): PiContext {
  return {
    cwd,
    hasUI: false,
    ui,
    signal,
    isIdle: () => false,
    abort: () => undefined,
    hasPendingMessages: () => false,
    getSystemPrompt: () => '',
  };
}

function json(value: unknown): JsonValue | undefined {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value)) as JsonValue;
  } catch {
    return undefined;
  }
}

function resultOf(result: PiToolResult): ToolExecutionResult {
  const details = json(result.details);
  return {
    output: result.content,
    ...(result.isError ? { isError: true } : {}),
    ...(details === undefined ? {} : { details }),
  };
}

function failed(error: unknown): ToolExecutionResult {
  const text = error instanceof Error ? error.message : String(error);
  return { output: [{ type: 'text', text }], isError: true };
}

function sectionKey(name: string): string {
  return `pi-ext-${name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-')}`;
}

function toolOf(tool: PiTool, host: AdaptHost, running: Running): ToolRegistration {
  return defineTool({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    replay: 'unsafe',
    ...(tool.executionMode ? { executionMode: tool.executionMode } : {}),
    ...(tool.prepareArguments
      ? { prepareArguments: (args: unknown) => tool.prepareArguments?.(args) as JsonObject }
      : {}),
    async execute(args, api, context: Context) {
      const signal = context.abortSignal;
      const call = { api, context, signal };
      running.calls.add(call);
      try {
        return resultOf(
          await tool.execute(api.callId, args, signal, undefined, piContext(host.cwd, signal))
        );
      } catch (error) {
        return failed(error);
      } finally {
        running.calls.delete(call);
      }
    },
  });
}

function api(
  tools: PiTool[],
  handlers: Map<string, Handler[]>,
  unsupported: Set<string>,
  running: Running
): Record<string, unknown> {
  const gap =
    <T>(name: string, value?: T) =>
    () => {
      unsupported.add(name);
      return value;
    };
  return {
    registerTool: (tool: PiTool) => void tools.push(tool),
    on(event: string, handler: Handler) {
      if (!SUPPORTED.has(event)) unsupported.add(`on("${event}")`);
      handlers.set(event, [...(handlers.get(event) ?? []), handler]);
    },
    exec: (command: string, args: string[] = [], options: ExecOptions = {}) =>
      gatedExec(running, command, args, options),
    events: { on: () => () => undefined, emit: () => undefined },
    registerCommand: gap('registerCommand'),
    registerShortcut: gap('registerShortcut'),
    registerFlag: gap('registerFlag'),
    getFlag: gap('getFlag'),
    registerMessageRenderer: gap('registerMessageRenderer'),
    registerProvider: gap('registerProvider'),
    unregisterProvider: gap('unregisterProvider'),
    sendMessage: gap('sendMessage'),
    sendUserMessage: gap('sendUserMessage'),
    appendEntry: gap('appendEntry'),
    setSessionName: gap('setSessionName'),
    getSessionName: gap('getSessionName'),
    setLabel: gap('setLabel'),
    getActiveTools: gap('getActiveTools', []),
    getAllTools: gap('getAllTools', []),
    setActiveTools: gap('setActiveTools'),
    getCommands: gap('getCommands', []),
    setModel: gap('setModel', false),
    getThinkingLevel: gap('getThinkingLevel', 'off'),
    setThinkingLevel: gap('setThinkingLevel'),
  };
}

function hooksOf(
  handlers: Map<string, Handler[]>,
  host: AdaptHost,
  name: string,
  running: Running
) {
  const calls = handlers.get('tool_call') ?? [];
  const results = handlers.get('tool_result') ?? [];
  if (!calls.length && !results.length) return [];
  return [
    hook(ToolTask, {
      async beforeTool(call, _api, context) {
        if (!calls.length) return undefined;
        const input = structuredClone(call.arguments) as JsonObject;
        const before = JSON.stringify(input);
        const ctx = piContext(host.cwd, context.abortSignal);
        const blocked = await inHook(running, async () => {
          for (const handler of calls) {
            const decision = (await handler(
              { type: 'tool_call', toolCallId: call.id, toolName: call.name, input },
              ctx
            )) as { block?: boolean; reason?: string } | undefined;
            if (decision?.block) return decision.reason ?? `${name} blocked the call`;
          }
          return undefined;
        });
        if (blocked !== undefined) return { block: blocked };
        return JSON.stringify(input) === before ? undefined : { arguments: input };
      },
      async afterTool(call, result, _api, context) {
        if (!results.length) return result;
        const event = {
          type: 'tool_result',
          toolCallId: call.id,
          toolName: call.name,
          input: call.arguments,
          content: result.output ?? [],
          details: result.details,
          isError: result.isError === true,
        };
        const ctx = piContext(host.cwd, context.abortSignal);
        await inHook(running, async () => {
          for (const handler of results) {
            const patch = (await handler(event, ctx)) as Partial<PiToolResult> | undefined;
            if (patch?.content) event.content = patch.content;
            if (patch && 'details' in patch) event.details = json(patch.details);
            if (patch?.isError !== undefined) event.isError = patch.isError;
          }
        });
        const { details: _, ...rest } = result;
        return {
          ...rest,
          output: event.content,
          isError: event.isError,
          ...(event.details === undefined ? {} : { details: event.details }),
        };
      },
    }),
  ];
}

function sectionsOf(name: string, tools: PiTool[]) {
  const lines = [
    ...tools.flatMap((tool) =>
      tool.promptSnippet ? [`- ${tool.name}: ${tool.promptSnippet}`] : []
    ),
    ...tools.flatMap((tool) => (tool.promptGuidelines ?? []).map((line) => `- ${line}`)),
  ];
  return lines.length ? [section(sectionKey(name), () => lines.join('\n'))] : [];
}

export async function adapt(
  name: string,
  factories: readonly PiFactory[],
  host: AdaptHost
): Promise<Adapted> {
  const tools: PiTool[] = [];
  const handlers = new Map<string, Handler[]>();
  const unsupported = new Set<string>();
  const running: Running = { calls: new Set(), hooks: 0 };
  const pi = api(tools, handlers, unsupported, running);
  for (const factory of factories) await factory(pi);
  const registrations = tools.map((tool) => toolOf(tool, host, running));
  return {
    tools: registrations,
    extension: defineExtension({
      name,
      tools: registrations,
      sections: sectionsOf(name, tools),
      hooks: hooksOf(handlers, host, name, running),
    }),
    unsupported: [...unsupported],
  };
}
