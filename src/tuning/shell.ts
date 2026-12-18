import type { Context } from '@earendil-works/chord/context';
import { utf8ByteLength } from '@earendil-works/chord/output';
import { type ToolRegistration, type Wrap, wrapTool } from '@earendil-works/pi-durable';
import type { ExecutionEnv, ShellExecOptions } from '@earendil-works/pi-durable/env';
import { withExec } from '../kernel/with-exec.ts';

type Result = Awaited<ReturnType<ToolRegistration['execute']>>;
type Block = { type: string; text?: string };
type Diagnostic = { severity: string; message: string; code?: string };
type Limits = { maxBytes: number; maxLines: number };

export const PENDING_MAX = 4096;
export const LIMITS: Limits = { maxBytes: 51200, maxLines: 2000 };
const IMAGE_LINE = /^<img:.+>\r?$/;

export function frame(line: string): string {
  const parts = line.split('\r');
  for (let at = parts.length - 1; at >= 0; at--) if (parts[at] !== '') return parts[at] as string;
  return '';
}

export class Frames {
  #pending = '';

  push(text: string): string {
    const joined = this.#pending + text;
    const end = joined.lastIndexOf('\n');
    const done = end === -1 ? '' : joined.slice(0, end + 1);
    let rest = end === -1 ? joined : joined.slice(end + 1);
    if (rest.includes('\r')) {
      const last = frame(rest);
      rest = rest.endsWith('\r') ? `${last}\r` : last;
    }
    let out = done ? `${done.slice(0, -1).split('\n').map(frame).join('\n')}\n` : '';
    if (rest.length > PENDING_MAX) {
      out += rest.replace(/\r$/, '');
      rest = '';
    }
    this.#pending = rest;
    return out;
  }

  end(): string {
    const rest = frame(this.#pending);
    this.#pending = '';
    return rest;
  }
}

export class Head {
  readonly limits: Limits;
  text = '';
  bytes = 0;
  lines = 0;
  #last = '';

  constructor(limits: Limits) {
    this.limits = limits;
  }

  push(text: string): void {
    if (!text) return;
    this.bytes += utf8ByteLength(text);
    for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) this.lines++;
    this.#last = text.at(-1) as string;
    const room = this.limits.maxBytes + 1 - utf8ByteLength(this.text);
    if (room > 0 && newlines(this.text) < this.limits.maxLines) this.text += text.slice(0, room);
  }

  get total(): number {
    return this.lines + (this.bytes > 0 && this.#last !== '\n' ? 1 : 0);
  }
}

function newlines(text: string): number {
  let count = 0;
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) count++;
  return count;
}

function bytesCut(text: string, bytes: number, from: 'start' | 'end'): string {
  const encoded = new TextEncoder().encode(text);
  const slice =
    from === 'start' ? encoded.subarray(0, bytes) : encoded.subarray(encoded.length - bytes);
  return new TextDecoder().decode(slice).replace(from === 'start' ? /\uFFFD$/ : /^\uFFFD/, '');
}

export function headOf(text: string, limits: Limits): { shown: string; lines: number } {
  const rows = text.split('\n');
  rows.pop();
  const kept: string[] = [];
  let bytes = 0;
  for (const row of rows) {
    const size = utf8ByteLength(row) + 1;
    if (kept.length >= limits.maxLines || bytes + size > limits.maxBytes) break;
    kept.push(row);
    bytes += size;
  }
  if (!kept.length) return { shown: `${bytesCut(text, limits.maxBytes, 'start')}\n`, lines: 0 };
  const shown = kept.filter((row) => !IMAGE_LINE.test(row));
  return { shown: shown.length ? `${shown.join('\n')}\n` : '', lines: kept.length };
}

export function tailOf(text: string, limits: Limits): { shown: string; lines: number } {
  if (text === '') return { shown: '', lines: 0 };
  const ended = text.endsWith('\n');
  const rows = (ended ? text.slice(0, -1) : text).split('\n');
  const kept: string[] = [];
  let bytes = ended ? 1 : 0;
  for (let at = rows.length - 1; at >= 0; at--) {
    const size = utf8ByteLength(rows[at] as string) + (kept.length ? 1 : 0);
    if (kept.length >= limits.maxLines || bytes + size > limits.maxBytes) break;
    kept.unshift(rows[at] as string);
    bytes += size;
  }
  if (!kept.length) return { shown: bytesCut(text, limits.maxBytes, 'end'), lines: 1 };
  return { shown: `${kept.join('\n')}${ended ? '\n' : ''}`, lines: kept.length };
}

function rowsOf(text: string): number {
  return newlines(text) + (text !== '' && !text.endsWith('\n') ? 1 : 0);
}

export interface Joined {
  text: string;
  first: number;
  last: number;
}

export function joined(
  head: Head,
  tail: string,
  retained: string,
  limits: Limits = LIMITS
): Joined {
  const start = headOf(head.text, head.limits);
  const added = Math.max(0, rowsOf(tail) - rowsOf(retained));
  const sample = '[… lines 0000000000–0000000000 omitted …]\n';
  const end = tailOf(tail, {
    maxBytes: limits.maxBytes - utf8ByteLength(start.shown) - utf8ByteLength(sample),
    maxLines: limits.maxLines - rowsOf(start.shown) - 1,
  });
  const first = start.lines + 1;
  const last = head.total - Math.max(0, end.lines - added);
  const note = last >= first ? `[… lines ${first}–${last} omitted …]\n` : '[… output omitted …]\n';
  return { text: `${start.shown}${note}${end.shown}`, first, last };
}

function textOf(result: Result): string | undefined {
  const output = result.output as readonly Block[] | undefined;
  if (!output) return undefined;
  return output
    .filter((block) => block.type === 'text')
    .map((block) => block.text as string)
    .join('');
}

function replaced(output: readonly Block[] | undefined, text: string): Block[] {
  if (!output?.some((block) => block.type === 'text'))
    return [{ type: 'text', text }, ...(output ?? [])];
  let done = false;
  return output.flatMap((block) => {
    if (block.type !== 'text') return [block];
    if (done) return [];
    done = true;
    return [{ ...block, text }];
  });
}

function shaped(env: ExecutionEnv, head: Head): ExecutionEnv {
  const exec: ExecutionEnv['exec'] = async (command, options, context) => {
    const streams = { stdout: new Frames(), stderr: new Frames() };
    let last:
      | { at: Context; info: Parameters<NonNullable<ShellExecOptions['onOutput']>>[2] }
      | undefined;
    const emit: NonNullable<ShellExecOptions['onOutput']> = (text, at, info) => {
      if (!text) return;
      head.push(text);
      options?.onOutput?.(text, at, info);
    };
    const onOutput: NonNullable<ShellExecOptions['onOutput']> = (text, at, info) => {
      last = { at, info };
      emit(streams[info.stream].push(text), at, info);
    };
    try {
      return await env.exec(command, { ...options, onOutput }, context);
    } finally {
      for (const stream of ['stdout', 'stderr'] as const)
        emit(streams[stream].end(), last?.at ?? context, { ...last?.info, stream });
    }
  };
  return withExec(env, exec);
}

function truncation(diagnostic: Diagnostic): boolean {
  return diagnostic.code === 'truncated';
}

export function shellOutput(bash: ToolRegistration): Wrap {
  return wrapTool(bash, (inner) => ({
    ...inner,
    async execute(args, api, context: Context) {
      if (!api.env) return inner.execute(args, api, context);
      const window = api.outputWindow;
      const limits = window ? { maxBytes: window.maxBytes, maxLines: window.maxLines } : LIMITS;
      const head = new Head({
        maxBytes: Math.floor(limits.maxBytes / 3),
        maxLines: Math.floor(limits.maxLines / 3),
      });
      const wrapped = Object.create(api, {
        env: { value: shaped(api.env, head) },
        outputWindow: { value: undefined },
      });
      const result = await inner.execute(args, wrapped, context);
      if (result.kind !== undefined) return result;
      const retained = api.retainedOutput();
      if (!retained.truncated) return result;
      const text = joined(head, textOf(result) ?? retained.text, retained.text, limits);
      const structured = result.structuredOutput;
      const diagnostics = ((result.diagnostics ?? []) as Diagnostic[]).filter(
        (diagnostic) => !truncation(diagnostic)
      );
      const message =
        text.last >= text.first
          ? `Output truncated to its start and end: lines ${text.first}–${text.last} of ${head.total} dropped\nsed -n '${text.first},${text.last}p' on the full output prints them.`
          : 'Output truncated to its start and end: part of it dropped';
      return {
        ...result,
        output: replaced(result.output as readonly Block[] | undefined, text.text),
        diagnostics: [
          ...diagnostics,
          {
            severity: 'warn',
            code: 'truncated',
            message,
          },
        ],
        ...(structured && typeof structured === 'object' && !Array.isArray(structured)
          ? { structuredOutput: { ...structured, output: text.text } }
          : {}),
      } as Result;
    },
  }));
}
