import type { ShownAlwaysTool } from '../guests/seats.ts';
import { KEY_COLLISION, type ScrubOptions, scrubText, scrubValues } from '../secrets/scrub.ts';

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

export function summaryOf(args: Record<string, unknown>): string {
  const values = Object.values(args);
  const text = values.length === 1 && typeof values[0] === 'string' ? values[0] : canonical(args);
  return text.length > SUMMARY_LENGTH ? `${text.slice(0, SUMMARY_LENGTH - 1)}…` : text;
}

export async function shownArguments(text: string, options?: ScrubOptions): Promise<string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return OMITTED;
  }
  try {
    return canonical(await scrubValues(parsed, { ...options, keys: true }));
  } catch (error) {
    if (error instanceof Error && error.message === KEY_COLLISION) return OMITTED;
    throw error;
  }
}

export async function shownRules(
  rules: readonly ShownAlwaysTool[],
  signal?: AbortSignal
): Promise<ShownAlwaysTool[]> {
  return Promise.all(
    rules.map(async (rule) => ({
      ...rule,
      tool: await scrubText(rule.tool, { signal }),
      arguments: await shownArguments(rule.arguments, { signal }),
    }))
  );
}
