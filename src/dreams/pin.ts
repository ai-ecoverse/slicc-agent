import type { ToolHookCall } from '@earendil-works/pi-durable';
import { MEMORY_WRITE } from '../memory/prompt.ts';
import { SOURCES } from './kernel.ts';
import type { DreamInput } from './prompts.ts';

export function resolved(path: string, cwd: string, home: string): string {
  const absolute = path.startsWith('~/')
    ? `${home}/${path.slice(2)}`
    : path === '~'
      ? home
      : path.startsWith('/')
        ? path
        : `${cwd}/${path}`;
  const parts: string[] = [];
  for (const part of absolute.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return `/${parts.join('/')}`;
}

export function within(path: string, dir: string): boolean {
  return path === dir || path.startsWith(`${dir}/`);
}

export function dreamPin(call: ToolHookCall, input: DreamInput): true | string {
  const args = (call.arguments ?? {}) as { path?: unknown; scope?: unknown };
  if (input.kind === 'memory')
    return call.name === MEMORY_WRITE && args.scope !== 'global'
      ? true
      : `This dream changes only the memory of cone ${input.name}, with ${MEMORY_WRITE}.`;
  if (call.name === 'bash') return true;
  const root = input.real ?? input.root ?? '/';
  const home = input.bundle?.home ?? '/';
  const sources = `${home}/${SOURCES}`;
  const path = typeof args.path === 'string' ? resolved(args.path, root, home) : undefined;
  if (path && (call.name === 'write' || call.name === 'edit') && within(path, root)) return true;
  if (path && call.name === 'read' && (within(path, root) || within(path, sources))) return true;
  return `This dream writes only under ${root}, and reads only there and in ${sources}.`;
}
