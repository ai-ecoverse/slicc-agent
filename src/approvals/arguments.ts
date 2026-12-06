import type { ShownAlwaysTool } from '../guests/seats.ts';
import {
  type Collect,
  KEY_COLLISION,
  type ScrubOptions,
  scrubBatch,
  scrubValues,
} from '../secrets/scrub.ts';

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
      .join(',')}}`;
  return JSON.stringify(value ?? null);
}

export function scrubbedArguments(
  args: Record<string, unknown>,
  options?: ScrubOptions
): Promise<Record<string, unknown>> {
  return scrubValues(args, { ...options, keys: true });
}

export const OMITTED = '"Arguments unavailable"';
export const SUMMARY_LENGTH = 2000;

export function callText(args: Record<string, unknown>): string {
  const values = Object.values(args);
  return values.length === 1 && typeof values[0] === 'string' ? values[0] : canonical(args);
}

export function summaryOf(args: Record<string, unknown>): string {
  const text = callText(args);
  return text.length > SUMMARY_LENGTH ? `${text.slice(0, SUMMARY_LENGTH - 1)}…` : text;
}

export function argumentReader(collect: Collect, text: string): () => string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return () => OMITTED;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return () => OMITTED;
  const read = collect(parsed, true);
  return () => {
    try {
      return canonical(read());
    } catch (error) {
      if (error instanceof Error && error.message === KEY_COLLISION) return OMITTED;
      throw error;
    }
  };
}

export function shownArguments(text: string, options?: ScrubOptions): Promise<string> {
  return scrubBatch((collect) => argumentReader(collect, text), options);
}

export async function shownRules(
  rules: readonly ShownAlwaysTool[],
  signal?: AbortSignal
): Promise<ShownAlwaysTool[]> {
  return scrubBatch(
    (collect) => {
      const readers = rules.map((rule) => {
        const tool = collect(rule.tool);
        const args = argumentReader(collect, rule.arguments);
        return () => ({ ...rule, tool: tool(), arguments: args() });
      });
      return () => readers.map((read) => read());
    },
    { signal }
  );
}
