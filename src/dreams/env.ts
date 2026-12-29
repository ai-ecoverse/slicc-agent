import type { Context } from '@earendil-works/chord/context';
import {
  type ConversationId,
  type ToolExecutionApi,
  type ToolRegistration,
  type Wrap,
  wrapTool,
} from '@earendil-works/pi-durable';
import { type ExecutionEnv, err, FileError, type Result } from '@earendil-works/pi-durable/env';
import { openedAt, opens } from '../files/opens.ts';
import { replaced, withExec } from '../kernel/with-exec.ts';
import { allowOf, refusedIn } from './allow.ts';
import { within } from './paths.ts';
import { placeIn } from './pin.ts';
import type { DreamInput } from './prompts.ts';

export const DREAM_ENV = 'slicc.dream-env';
export const WIKI_ROOT = 'WIKI_ROOT';
export const SPECIAL = ['/proc', '/dev', '/sys'];
export const LINKED =
  'A dream can read files in a linked folder only if they are part of its bundle.';
const ONLY = 'A dream reads only regular files, and nothing in /proc, /dev or /sys.';

export type EnvDeps = {
  input(conversationId: ConversationId, context: Context): Promise<DreamInput | undefined>;
  reads(
    conversationId: ConversationId,
    cwd: string,
    context: Context
  ): Promise<ExecutionEnv | undefined>;
};

export function rooted(env: ExecutionEnv, root: string): ExecutionEnv {
  return withExec(env, (command, options, context) =>
    env.exec(command, { ...options, env: { ...options?.env, [WIKI_ROOT]: root } }, context)
  );
}

const told = <T>(path: string, result: Result<T, FileError>): Result<T, FileError> =>
  !result.ok && result.error.code === 'not_supported'
    ? err(new FileError('not_supported', LINKED, path))
    : result;

export async function realPath(
  env: ExecutionEnv,
  path: string,
  context: Context,
  rule = ''
): Promise<Result<string, FileError>> {
  const real = told(path, await env.canonicalPath(path, context));
  if (!real.ok && real.error.message === LINKED) return real;
  const special = real.ok && SPECIAL.find((dir) => within(real.value, dir));
  if (real.ok && !special) return real;
  const why = real.ok ? `it leads into ${special}` : real.error.message;
  return err(new FileError('invalid', `${path} can't be read (${why}).${rule}`, path));
}

export function regularFiles(env: ExecutionEnv): ExecutionEnv {
  const opened = async <T>(
    path: string,
    context: Context,
    open: (real: string) => Promise<Result<T, FileError>>
  ): Promise<Result<T, FileError>> => {
    const real = await realPath(env, path, context, ` ${ONLY}`);
    return real.ok ? told(path, await open(real.value)) : real;
  };
  return replaced(env, {
    exists: async (path, context) => told(path, await env.exists(path, context)),
    openBinaryReader: (path, options, context) =>
      opened(path, context, (real) => env.openBinaryReader(real, options, context)),
    readBinaryFile: (path, context) =>
      opened(path, context, (real) => env.readBinaryFile(real, context)),
  });
}

export function fileTarget(path: string, root: string): string {
  const parts: string[] = [];
  for (const part of (path.startsWith('/') ? path : `${root}/${path}`).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return `/${parts.join('/')}`;
}

const refusal = (text: string) => ({
  output: [{ type: 'text' as const, text: `Refused: ${text}.` }],
  isError: true,
});

const using = (api: ToolExecutionApi, env: ExecutionEnv) =>
  Object.create(api, { env: { value: env } }) as ToolExecutionApi;

export function dreamWraps(deps: EnvDeps, tools: readonly ToolRegistration[]): Wrap[] {
  const named = (name: string) => tools.find((tool) => tool.name === name) as ToolRegistration;
  const bash = wrapTool(named('bash'), (inner) => ({
    ...inner,
    async execute(args, api, context: Context) {
      const input = await deps.input(api.conversationId, context);
      if (input?.kind !== 'kb' || !api.env) return inner.execute(args, api, context);
      const command = String((args as { command?: unknown }).command ?? '');
      const place = placeIn(input);
      const refused = refusedIn(command, input.allow ?? allowOf(undefined), place);
      if (refused) return refusal(refused);
      return inner.execute(args, using(api, rooted(api.env, place.root)), context);
    },
  }));
  const read = wrapTool(named('read'), (inner) => ({
    ...inner,
    async execute(args, api, context: Context) {
      const input = await deps.input(api.conversationId, context);
      if (input?.kind !== 'kb' || !api.env) return inner.execute(args, api, context);
      const place = placeIn(input);
      const path = (args as { path?: unknown }).path;
      const target = typeof path === 'string' ? fileTarget(path, place.root) : place.root;
      const own = within(target, place.root) || within(target, place.home);
      const reads = own ? undefined : await deps.reads(api.conversationId, place.root, context);
      if (!reads) return inner.execute(args, api, context);
      const env = regularFiles(reads);
      const found = typeof path === 'string' ? await opens('read', path, env, context) : path;
      const result = await inner.execute(
        { ...(args as object), path: found },
        using(api, env),
        context
      );
      return found === path ? result : openedAt(result, String(found));
    },
  }));
  return [bash, read];
}
