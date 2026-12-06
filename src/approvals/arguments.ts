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

function shownText(args: Record<string, unknown>): string {
  const values = Object.values(args);
  return values.length === 1 && typeof values[0] === 'string' ? values[0] : canonical(args);
}

export function summaryOf(args: Record<string, unknown>): string {
  const text = shownText(args);
  return text.length > SUMMARY_LENGTH ? `${text.slice(0, SUMMARY_LENGTH - 1)}…` : text;
}

export const summaryCut = (args: Record<string, unknown>): boolean =>
  shownText(args).length > SUMMARY_LENGTH;

const COMPACT: Record<string, string> = { bash: 'command', read: 'path' };

export function callText(tool: string, args: Record<string, unknown>): string {
  const key = Object.hasOwn(COMPACT, tool) ? COMPACT[tool] : undefined;
  const keys = Object.keys(args);
  const value = key && keys.length === 1 && keys[0] === key ? args[key] : undefined;
  return typeof value === 'string' ? value : canonical(args);
}

export function argumentsOf(text: string | undefined): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text ?? '');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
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
