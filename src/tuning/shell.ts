import type { Context } from '@earendil-works/chord/context';
import { OutputBuffer, utf8ByteLength } from '@earendil-works/chord/output';
import { type ToolRegistration, type Wrap, wrapTool } from '@earendil-works/pi-durable';
import type { ExecutionEnv, ShellExecOptions } from '@earendil-works/pi-durable/env';
import { withExec } from '../kernel/with-exec.ts';

type Result = Awaited<ReturnType<ToolRegistration['execute']>>;
type Block = { type: string; text?: string };
type Diagnostic = { severity: string; message: string; code?: string };
type Limits = { maxBytes: number; maxLines: number };

export const PENDING_MAX = 4096;
export const QUIET_MS = 300;
export const LIMITS: Limits = { maxBytes: 51200, maxLines: 2000 };
const IMAGE_LINE = /^<img:.+>\r?$/;

export function frame(line: string): string {
  const parts = line.split('\r');
  for (let at = parts.length - 1; at >= 0; at--) if (parts[at] !== '') return parts[at] as string;
  return '';
}

export type Piece = { done: string; live: string };

export class Frames {
  #pending = '';
  #shown = '';

  #after(line: string): string {
    if (!this.#shown) return line;
    return line.startsWith(this.#shown) ? line.slice(this.#shown.length) : `\n${line}`;
  }

  push(text: string): Piece {
    const joined = this.#pending + text;
    const end = joined.lastIndexOf('\n');
    const lines = end === -1 ? [] : joined.slice(0, end).split('\n').map(frame);
    let rest = end === -1 ? joined : joined.slice(end + 1);
    if (rest.includes('\r')) {
      const last = frame(rest);
      rest = rest.endsWith('\r') ? `${last}\r` : last;
    }
    let done = lines.length ? `${lines.join('\n')}\n` : '';
    let live = '';
    if (lines.length) {
      const [first, ...others] = lines as [string, ...string[]];
      live = `${[this.#after(first), ...others].join('\n')}\n`;
      this.#shown = '';
    }
    if (rest.length > PENDING_MAX) {
      const kept = rest.replace(/\r$/, '');
      done += kept;
      live += this.#after(kept);
      this.#shown = '';
      rest = '';
    }
    this.#pending = rest;
    return { done, live };
  }

  flush(): string {
    const line = frame(this.#pending);
    if (!line || line === this.#shown) return '';
    const live = this.#after(line);
    this.#shown = line;
    return live;
  }

  end(): Piece {
    const done = frame(this.#pending);
    const live = done ? this.#after(done) : '';
    this.#pending = '';
    this.#shown = '';
    return { done, live };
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

type OnOutput = NonNullable<ShellExecOptions['onOutput']>;
type Info = Parameters<OnOutput>[2];

function shaped(env: ExecutionEnv, kept: (text: string) => void): ExecutionEnv {
  const exec: ExecutionEnv['exec'] = async (command, options, context) => {
    const streams = { stdout: new Frames(), stderr: new Frames() };
    const timers = new Map<Info['stream'], ReturnType<typeof setTimeout>>();
    let last: { at: Context; info: Info } | undefined;
    const live: OnOutput = (text, at, info) => {
      if (text) options?.onOutput?.(text, at, info);
    };
    const quiet = (at: Context, info: Info) => {
      clearTimeout(timers.get(info.stream));
      timers.set(
        info.stream,
        setTimeout(() => live(streams[info.stream].flush(), at, info), QUIET_MS)
      );
    };
    const onOutput: OnOutput = (text, at, info) => {
      last = { at, info };
      const piece = streams[info.stream].push(text);
      kept(piece.done);
      live(piece.live, at, info);
      quiet(at, info);
    };
    try {
      return await env.exec(command, { ...options, onOutput }, context);
    } finally {
      for (const timer of timers.values()) clearTimeout(timer);
      for (const stream of ['stdout', 'stderr'] as const) {
        const piece = streams[stream].end();
        kept(piece.done);
        live(piece.live, last?.at ?? context, { ...last?.info, stream });
      }
    }
  };
  return withExec(env, exec);
}

function rewritten(result: Result, text: string): Result {
  const structured = result.structuredOutput;
  return {
    ...result,
    output: replaced(result.output as readonly Block[] | undefined, text),
    ...(structured && typeof structured === 'object' && !Array.isArray(structured)
      ? { structuredOutput: { ...structured, output: text } }
      : {}),
  } as Result;
}

async function ran(run: () => Promise<Result>, context: Context): Promise<Result> {
  try {
    return await run();
  } catch (error) {
    if (context.abortSignal?.aborted) throw error;
    const message = error instanceof Error ? error.message : String(error);
    return { isError: true, diagnostics: [{ severity: 'error', code: 'tool_error', message }] };
  }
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
      const canonical = new OutputBuffer({ ...limits, retain: 'tail' });
      const kept = (text: string) => {
        if (!text) return;
        head.push(text);
        canonical.push(text);
      };
      const retainedOutput = () => {
        const snapshot = canonical.snapshot();
        return { text: snapshot.text, truncated: snapshot.droppedBytes > 0 };
      };
      const wrapped = Object.create(api, {
        env: { value: shaped(api.env, kept) },
        outputWindow: { value: undefined },
        retainedOutput: { value: retainedOutput },
      });
      const result = await ran(() => inner.execute(args, wrapped, context), context);
      if (result.kind !== undefined) return result;
      const retained = retainedOutput();
      const raw = textOf(result) ?? retained.text;
      if (!retained.truncated)
        return result.output === undefined && api.retainedOutput().text !== raw
          ? rewritten(result, raw)
          : result;
      const text = joined(head, raw, retained.text, limits);
      const diagnostics = ((result.diagnostics ?? []) as Diagnostic[]).filter(
        (diagnostic) => !truncation(diagnostic)
      );
      const message =
        text.last >= text.first
          ? `Output truncated to its start and end: lines ${text.first}–${text.last} of ${head.total} dropped\nsed -n '${text.first},${text.last}p' on the full output prints them.`
          : 'Output truncated to its start and end: part of it dropped';
      return {
        ...rewritten(result, text.text),
        diagnostics: [...diagnostics, { severity: 'warn', code: 'truncated', message }],
      } as Result;
    },
  }));
}
