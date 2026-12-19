import type { Context } from '@earendil-works/chord/context';
import { utf8ByteLength } from '@earendil-works/chord/output';
import { type ToolRegistration, type Wrap, wrapTool } from '@earendil-works/pi-durable';

type Result = Awaited<ReturnType<ToolRegistration['execute']>>;

export const DIFF_MAX = 3000;

function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function diffShown(diff: string): string {
  if (diff.length <= DIFF_MAX) return diff;
  const cut = diff.lastIndexOf('\n', DIFF_MAX);
  return `${diff.slice(0, cut > 0 ? cut : DIFF_MAX)}\n[… diff cut; read the file for the rest …]`;
}

function diffOf(result: Result): string {
  const details = result.details as { diff?: unknown } | undefined;
  return typeof details?.diff === 'string' ? details.diff : '';
}

export function editResult(edit: ToolRegistration): Wrap {
  return wrapTool(edit, (inner) => ({
    ...inner,
    async execute(args, api, context: Context) {
      const result = await inner.execute(args, api, context);
      if (result.kind !== undefined || result.isError) return result;
      const { path, edits } = args as { path: string; edits: readonly unknown[] };
      const diff = diffOf(result);
      const head = `Edited ${path} (${count(edits.length, 'replacement')}).`;
      const text = diff ? `${head} Changed lines (- old, + new):\n${diffShown(diff)}` : head;
      return { ...result, output: [{ type: 'text', text }] } as Result;
    },
  }));
}

function rows(text: string): number {
  if (text === '') return 0;
  const breaks = text.split('\n').length - 1;
  return breaks + (text.endsWith('\n') ? 0 : 1);
}

export function writeResult(write: ToolRegistration): Wrap {
  return wrapTool(write, (inner) => ({
    ...inner,
    async execute(args, api, context: Context) {
      const result = await inner.execute(args, api, context);
      if (result.kind !== undefined || result.isError) return result;
      const { path, content } = args as { path: string; content: string };
      const text = `Wrote ${path} (${count(rows(content), 'line')}, ${count(utf8ByteLength(content), 'byte')}).`;
      return { ...result, output: [{ type: 'text', text }] } as Result;
    },
  }));
}
