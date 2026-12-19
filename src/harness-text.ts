export interface Diagnostic {
  severity: string;
  message: string;
}

type Part = { type: string; text?: string };

const LINE = /^\[(error|warn|info)\] (.*)$/;
export const OMITTED =
  /^\[… (?:lines (\d+)–(\d+) of (\d+) omitted \((\d+(?:\.\d)?[KM]?B)\)|(\d+(?:\.\d)?[KM]?B) omitted); .* …\]$/m;

export function rendered(diagnostics: readonly Diagnostic[]): string {
  return `<harness>\n${diagnostics.map((item) => `[${item.severity}] ${item.message}`).join('\n')}\n</harness>`;
}

function parsed(text: string): Diagnostic[] | undefined {
  const body = /^<harness>\n([\s\S]*)\n<\/harness>$/.exec(text)?.[1];
  if (body === undefined) return undefined;
  const found = body.split('\n').map((line) => LINE.exec(line));
  if (!found.every((match): match is RegExpExecArray => match !== null)) return undefined;
  return found.map(([, severity, message]) => ({ severity, message }) as Diagnostic);
}

export function framing<C extends string | readonly Part[] | undefined>(
  content: C,
  data: unknown
): { content: C; diagnostics: Diagnostic[] } {
  const last = Array.isArray(content) ? (content.at(-1) as Part | undefined) : undefined;
  const stored = (data as { diagnostics?: unknown } | undefined)?.diagnostics;
  const listed = Array.isArray(stored) ? (stored as Diagnostic[]) : parsed(last?.text ?? '');
  if (!listed?.length || last?.type !== 'text' || last.text !== rendered(listed))
    return { content, diagnostics: [] };
  return {
    content: (content as readonly Part[]).slice(0, -1) as unknown as C,
    diagnostics: listed,
  };
}
