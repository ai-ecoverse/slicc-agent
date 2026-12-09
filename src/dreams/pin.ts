import type { ToolHookCall } from '@earendil-works/pi-durable';
import { MEMORY_WRITE } from '../memory/prompt.ts';
import { allowOf, judge, type Place, toolAllowed } from './allow.ts';
import { resolved, within } from './paths.ts';
import type { DreamInput } from './prompts.ts';

export function placeIn(input: DreamInput): Place {
  return { root: input.real ?? input.root ?? '/', home: input.bundle?.home ?? '/' };
}

export function dreamPin(call: ToolHookCall, input: DreamInput): true | string {
  const args = (call.arguments ?? {}) as { path?: unknown; scope?: unknown; command?: unknown };
  if (input.kind === 'memory')
    return call.name === MEMORY_WRITE && args.scope !== 'global'
      ? true
      : `This dream changes only the memory of cone ${input.name}, with ${MEMORY_WRITE}.`;
  const allow = input.allow ?? allowOf(undefined);
  const place = placeIn(input);
  if (!toolAllowed(allow, call.name)) return `${call.name} isn't allowed in a dream.`;
  if (call.name === 'bash') {
    const judged = judge(typeof args.command === 'string' ? args.command : '', allow, place);
    return 'refused' in judged ? `Refused: ${judged.refused}.` : true;
  }
  if (call.name !== 'write' && call.name !== 'edit') return true;
  const path =
    typeof args.path === 'string' ? resolved(args.path, place.root, place.home) : undefined;
  if (path && within(path, place.root)) return true;
  return `This dream writes only under ${place.root}.`;
}
