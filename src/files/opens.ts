import type { Context } from '@earendil-works/chord/context';
import {
  type ConversationId,
  defineExtension,
  type Extension,
  type HookApi,
  hook,
  type JsonObject,
  type ToolExecutionApi,
  type ToolHookCall,
  type ToolRegistration,
  ToolTask,
  type Wrap,
  wrapTool,
} from '@earendil-works/pi-durable';
import { type ExecutionEnv, ok } from '@earendil-works/pi-durable/env';
import { CodingTools } from '@earendil-works/pi-durable/tools';
import { replaced } from '../kernel/with-exec.ts';

export const FILE_PATHS = 'slicc-file-paths';
export const FILE_PATHS_AGAIN = 'slicc-file-paths-again';
export const FILE_PATH_MEMO = 'slicc.file-path';

type FileTool = 'read' | 'write' | 'edit';
type Settled = { given: string; path: string };
type Env = (conversationId: ConversationId, context: Context) => Promise<ExecutionEnv | undefined>;

const PROBES: Record<FileTool, JsonObject> = {
  read: {},
  write: { content: '' },
  edit: { edits: [{ oldText: 'a', newText: 'b' }] },
};
const tools = new Map(
  (CodingTools.tools as readonly ToolRegistration[])
    .filter(({ name }) => Object.hasOwn(PROBES, name))
    .map((tool) => [tool.name as FileTool, tool])
);

const isFileTool = (name: string): name is FileTool => tools.has(name as FileTool);

const pathIn = (args: unknown): string | undefined => {
  const path = (args as { path?: unknown } | undefined)?.path;
  return typeof path === 'string' ? path : undefined;
};

async function probed(
  name: FileTool,
  path: string,
  env: ExecutionEnv,
  context: Context
): Promise<string | undefined> {
  const { promise, resolve } = Promise.withResolvers<string | undefined>();
  const found = async (at: string) => {
    resolve(at);
    throw new Error(at);
  };
  const probe = {
    id: crypto.randomUUID(),
    cwd: env.cwd,
    absolutePath: env.absolutePath.bind(env),
    exists: env.exists.bind(env),
    canonicalPath: async (at: string) => ok(at),
    openBinaryReader: found,
    fileInfo: found,
    writeFile: found,
  } as unknown as ExecutionEnv;
  const { execute } = tools.get(name) as ToolRegistration;
  execute({ ...PROBES[name], path }, { env: probe } as ToolExecutionApi, context).catch(() =>
    resolve(undefined)
  );
  return promise;
}

export async function opens(
  name: FileTool,
  path: string,
  env: ExecutionEnv,
  context: Context
): Promise<string> {
  const written = await env.absolutePath(path, context);
  const at =
    (await probed(name, path, env, context)) ?? (await probed('write', path, env, context));
  return at === undefined || (written.ok && written.value === at) ? path : at;
}

type Result = Awaited<ReturnType<ToolRegistration['execute']>>;

export const openedAt = (result: Result, path: string): Result =>
  result.kind === undefined
    ? { ...result, details: { ...(result.details as JsonObject | undefined), path } }
    : result;

const exactly = (tool: ToolRegistration): Wrap =>
  wrapTool(tool, (inner) => ({
    ...inner,
    async execute(args, api, context: Context) {
      const path = pathIn(args);
      if (path === undefined || !api.env) return inner.execute(args, api, context);
      const at = await api.env.absolutePath(path, context);
      const env = replaced(api.env, { absolutePath: async () => at, exists: async () => ok(true) });
      const using = Object.create(api, { env: { value: env } }) as ToolExecutionApi;
      return inner.execute(args, using, context);
    },
  }));

export interface FilePaths {
  readonly extension: Extension;
  readonly again: Extension;
  bind(env: Env): void;
}

export function filePaths(): FilePaths {
  let envOf: Env = async () => undefined;
  const settledAs = async (
    memo: string,
    given: string,
    call: ToolHookCall,
    api: HookApi,
    context: Context
  ) => {
    const known = await api.memo<Settled>(memo, context);
    if (known?.given === given) return known.path;
    const env = await envOf(api.conversationId, context).catch(() => undefined);
    if (!env) return given;
    const path = await opens(call.name as FileTool, given, env, context);
    if (!known) await api.memo<Settled>(memo, { given, path }, context);
    return path;
  };
  const settling = (memo: string, before?: string) =>
    hook(ToolTask, {
      async beforeTool(call, api, context) {
        const given = isFileTool(call.name) ? pathIn(call.arguments) : undefined;
        if (given === undefined) return undefined;
        if (before && (await api.memo<Settled>(before, context))?.path === given) return undefined;
        const path = await settledAs(memo, given, call, api, context);
        return path === given ? undefined : { arguments: { ...call.arguments, path } };
      },
    });
  const again = `${FILE_PATH_MEMO}-again`;
  return {
    extension: defineExtension({
      name: FILE_PATHS,
      wraps: [...tools.values()].map(exactly),
      hooks: [
        settling(FILE_PATH_MEMO),
        hook(ToolTask, {
          async afterTool(call, result, api, context) {
            if (!isFileTool(call.name)) return undefined;
            const first = await api.memo<Settled>(FILE_PATH_MEMO, context);
            const last = (await api.memo<Settled>(again, context)) ?? first;
            if (!first || !last || last.path === first.given) return undefined;
            return {
              ...result,
              details: { path: last.path, ...(result.details as JsonObject | undefined) },
            };
          },
        }),
      ],
    }),
    again: defineExtension({
      name: FILE_PATHS_AGAIN,
      hooks: [settling(again, FILE_PATH_MEMO)],
    }),
    bind(env) {
      envOf = env;
    },
  };
}
