import type { Context } from '@earendil-works/chord/context';
import {
  type ConversationId,
  type ToolExecutionApi,
  type ToolRegistration,
  type Wrap,
  wrapTool,
} from '@earendil-works/pi-durable';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { withExec } from '../kernel/with-exec.ts';
import { allowOf, judge } from './allow.ts';
import { within } from './paths.ts';
import { placeIn } from './pin.ts';
import type { DreamInput } from './prompts.ts';

export const DREAM_ENV = 'slicc.dream-env';
export const WIKI_ROOT = 'WIKI_ROOT';
export const SHELLS = ['bash', 'fnox'];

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

export async function shadowed(
  env: Pick<ExecutionEnv, 'exists'>,
  cone: string,
  names: readonly string[],
  context: Context
): Promise<boolean> {
  for (const name of [...SHELLS, ...names]) {
    const found = await env.exists(`/home/${cone}/.local/share/pnpm/bin/${name}`, context);
    if (!found.ok || found.value) return true;
  }
  return false;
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

async function bashEnv(
  deps: EnvDeps,
  input: DreamInput,
  command: string,
  api: ToolExecutionApi,
  context: Context
): Promise<ExecutionEnv | string> {
  const place = placeIn(input);
  const judged = judge(command, input.allow ?? allowOf(undefined), place);
  if ('refused' in judged) return judged.refused;
  const cone =
    judged.as === 'cone' && input.reads
      ? await deps.reads(api.conversationId, place.root, context)
      : undefined;
  const reads =
    cone && !(await shadowed(cone, input.cone, judged.names, context)) ? cone : undefined;
  return rooted(reads ?? (api.env as ExecutionEnv), place.root);
}

export function dreamWraps(deps: EnvDeps, tools: readonly ToolRegistration[]): Wrap[] {
  const named = (name: string) => tools.find((tool) => tool.name === name) as ToolRegistration;
  const bash = wrapTool(named('bash'), (inner) => ({
    ...inner,
    async execute(args, api, context: Context) {
      const input = await deps.input(api.conversationId, context);
      if (input?.kind !== 'kb' || !api.env) return inner.execute(args, api, context);
      const command = (args as { command?: unknown }).command;
      const env = await bashEnv(deps, input, String(command ?? ''), api, context);
      if (typeof env === 'string') return refusal(env);
      return inner.execute(args, using(api, env), context);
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
      return inner.execute(args, using(api, reads ?? api.env), context);
    },
  }));
  return [bash, read];
}
