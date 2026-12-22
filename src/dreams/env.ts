import type { Context } from '@earendil-works/chord/context';
import {
  type ConversationId,
  type ToolExecutionApi,
  type ToolRegistration,
  type Wrap,
  wrapTool,
} from '@earendil-works/pi-durable';
import { type ExecutionEnv, err, FileError, type Result } from '@earendil-works/pi-durable/env';
import { replaced, withExec } from '../kernel/with-exec.ts';
import { allowOf, refusedIn } from './allow.ts';
import { within } from './paths.ts';
import { placeIn } from './pin.ts';
import type { DreamInput } from './prompts.ts';

export const DREAM_ENV = 'slicc.dream-env';
export const WIKI_ROOT = 'WIKI_ROOT';
export const SPECIAL = ['/proc', '/dev', '/sys'];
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

export function regularFiles(env: ExecutionEnv): ExecutionEnv {
  const opened = async (path: string, context: Context): Promise<Result<string, FileError>> => {
    const real = await env.canonicalPath(path, context);
    const special = real.ok && SPECIAL.find((dir) => within(real.value, dir));
    if (real.ok && !special) return real;
    const why = real.ok ? `it leads into ${special}` : real.error.message;
    return err(new FileError('invalid', `${path} can't be read (${why}). ${ONLY}`, path));
  };
  return replaced(env, {
    async openBinaryReader(path, options, context) {
      const real = await opened(path, context);
      return real.ok ? env.openBinaryReader(real.value, options, context) : real;
    },
    async readBinaryFile(path, context) {
      const real = await opened(path, context);
      return real.ok ? env.readBinaryFile(real.value, context) : real;
    },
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
      return inner.execute(args, using(api, reads ? regularFiles(reads) : api.env), context);
    },
  }));
  return [bash, read];
}
