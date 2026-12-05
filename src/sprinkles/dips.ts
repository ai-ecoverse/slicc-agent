import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { EntryId, Harness } from '@earendil-works/pi-durable';
import type { Agents } from '../agents.ts';
import type { Licks } from '../licks/licks.ts';
import { targetOf } from './bridge.ts';
import type { SprinklesRuntime } from './index.ts';
import { describe, SprinklesDoc } from './sprinkles.ts';

export const DIP_STATE_BYTES = 64 * 1024;
export const DIP_STATES = 200;
export const NO_DIP_FILES =
  'A dip can only lick and keep state. For files or cgi-bin, make it a sprinkle in /home/sprinkles.';

export interface DipRef {
  agentId: string;
  entry: number;
  index: number;
}

export interface DipPayload {
  action: string;
  data: JsonValue | null;
}

const DIP_ID = /^dip:([^/]+)\/e([1-9][0-9]{0,14})\/(0|[1-9][0-9]{0,3})$/;
const STOPPED = new Set(['aborted', 'error']);

export function dipRef(id: string): DipRef | undefined {
  const match = DIP_ID.exec(id);
  if (!match) return undefined;
  return { agentId: match[1] as string, entry: Number(match[2]), index: Number(match[3]) };
}

export function dipId(ref: DipRef): string {
  return `dip:${ref.agentId}/e${ref.entry}/${ref.index}`;
}

export interface ShtmlBlock {
  html: string;
  closed: boolean;
}

const LINES = /(\r\n|\r|\n)/;
const LANG = /^[ \t]*([^ \t]*)/;
const REFERENCE = /&#(?:([0-9]{1,7})|[xX]([0-9a-fA-F]{1,6}));/g;
const BLANK = /^[ \t]*$/;
const QUOTE = /^ {0,3}>/;
const ITEM = /^ {0,3}(?:[-+*]|([0-9]{1,9})[.)])(?=[ \t]|$)/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const SETEXT = /^ {0,3}(?:=+|-+)[ \t]*$/;
const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const CLOSES = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const TAG =
  /^ {0,3}(?:<[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:[^ \t"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t]*\/?>|<\/[A-Za-z][A-Za-z0-9-]*[ \t]*>)[ \t]*$/;
const HTML: readonly (readonly [RegExp, RegExp | undefined])[] = [
  [/^ {0,3}<(?:pre|script|style|textarea)(?=[ \t>]|$)/i, /<\/(?:pre|script|style|textarea)>/i],
  [/^ {0,3}<!--/, /-->/],
  [/^ {0,3}<\?/, /\?>/],
  [/^ {0,3}<![A-Za-z]/, />/],
  [/^ {0,3}<!\[CDATA\[/, /\]\]>/],
  [
    /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?=[ \t>]|\/>|$)/i,
    undefined,
  ],
];

interface Line {
  text: string;
  column: number;
}

type Container = { quote: true } | { width: number; blank: 0 | 1 | 2 };

type Leaf =
  | { kind: 'text' | 'code' | 'loose' | 'done' }
  | { kind: 'html'; end: RegExp | undefined }
  | { kind: 'fence'; mark: string; indent: number; shtml: boolean; lines: string[] };

function indent(line: Line): number {
  let column = line.column;
  for (const char of line.text) {
    if (char === ' ') column++;
    else if (char === '\t') column += 4 - (column % 4);
    else break;
  }
  return column - line.column;
}

function skip(line: Line, width: number): Line {
  let column = line.column;
  let at = 0;
  while (column < line.column + width && (line.text[at] === ' ' || line.text[at] === '\t')) {
    const next = line.text[at] === ' ' ? column + 1 : column + 4 - (column % 4);
    if (next > line.column + width)
      return {
        text: ' '.repeat(next - line.column - width) + line.text.slice(at + 1),
        column: line.column + width,
      };
    column = next;
    at++;
  }
  return { text: line.text.slice(at), column };
}

function past(line: Line, chars: number): Line {
  return { text: line.text.slice(chars), column: line.column + chars };
}

function continues(container: Container, line: Line): Line | undefined {
  if ('quote' in container) {
    const quote = QUOTE.exec(line.text);
    return quote ? skip(past(line, quote[0].length), 1) : undefined;
  }
  if (BLANK.test(line.text)) {
    if (container.blank) container.blank = 2;
    return { text: '', column: line.column };
  }
  if (container.blank === 2) return undefined;
  container.blank = 0;
  return indent(line) >= container.width ? skip(line, container.width) : undefined;
}

function opens(line: Line, interrupt: boolean): { container: Container; rest: Line } | undefined {
  const quote = QUOTE.exec(line.text);
  if (quote) return { container: { quote: true }, rest: skip(past(line, quote[0].length), 1) };
  const item = RULE.test(line.text) ? null : ITEM.exec(line.text);
  if (!item) return undefined;
  const after = past(line, item[0].length);
  const blank = BLANK.test(after.text);
  if (interrupt && (blank || (item[1] !== undefined && Number(item[1]) !== 1))) return undefined;
  const gap = blank || indent(after) >= 5 ? 1 : indent(after);
  const rest = blank ? { text: '', column: after.column + 1 } : skip(after, gap);
  return { container: { width: item[0].length + gap, blank: blank ? 1 : 0 }, rest };
}

function fenceOf(line: Line): Leaf | undefined {
  const fence = FENCE.exec(line.text);
  if (!fence || (fence[2]?.[0] === '`' && fence[3]?.includes('`'))) return undefined;
  const [, spaces = '', mark = '', info = ''] = fence;
  const shtml = langOf(info) === 'shtml';
  return { kind: 'fence', mark, indent: spaces.length, shtml, lines: [] };
}

function langOf(info: string): string {
  return (LANG.exec(info)?.[1] ?? '').replace(REFERENCE, (_, decimal, hex) =>
    String.fromCharCode(Math.min(Number.parseInt(decimal ?? hex, decimal ? 10 : 16), 0xfffd))
  );
}

function htmlOf(line: Line, interrupt: boolean): Leaf | undefined {
  for (const [start, end] of HTML) {
    const open = start.exec(line.text);
    if (open)
      return end?.test(line.text.slice(open[0].length)) ? { kind: 'done' } : { kind: 'html', end };
  }
  return !interrupt && TAG.test(line.text) ? { kind: 'html', end: undefined } : undefined;
}

function starts(line: Line): boolean {
  return (
    BLANK.test(line.text) ||
    RULE.test(line.text) ||
    HEADING.test(line.text) ||
    !!opens(line, false) ||
    !!fenceOf(line) ||
    !!htmlOf(line, true)
  );
}

export function shtmlBlocks(text: string): ShtmlBlock[] {
  const blocks: ShtmlBlock[] = [];
  const stack: Container[] = [];
  let leaf: Leaf | undefined;
  let ending = '';
  const close = (closed = false): void => {
    if (leaf?.kind === 'fence' && leaf.shtml) blocks.push({ html: leaf.lines.join(''), closed });
    leaf = undefined;
  };
  const inside = (line: Line): boolean => {
    if (leaf?.kind === 'fence') {
      const end = CLOSES.exec(line.text)?.[1];
      if (end?.[0] === leaf.mark[0] && end.length >= leaf.mark.length) close(true);
      else leaf.lines.push((leaf.lines.length ? ending : '') + skip(line, leaf.indent).text);
      return true;
    }
    if (leaf?.kind === 'html') {
      if (leaf.end ? leaf.end.test(line.text) : BLANK.test(line.text)) leaf = undefined;
      return true;
    }
    if (leaf?.kind !== 'code' && leaf?.kind !== 'loose') return false;
    if (!BLANK.test(line.text) && indent(line) < 4) return false;
    leaf = { kind: 'code' };
    return true;
  };
  const begin = (line: Line, exited: boolean): void => {
    const ends = BLANK.test(line.text) || RULE.test(line.text) || HEADING.test(line.text);
    if (ends || (leaf?.kind === 'text' && SETEXT.test(line.text))) close();
    else if (indent(line) >= 4 && leaf?.kind !== 'text') leaf = { kind: exited ? 'loose' : 'code' };
    else {
      const next = fenceOf(line) ?? htmlOf(line, leaf?.kind === 'text');
      if (next) close();
      leaf = next?.kind === 'done' ? undefined : (next ?? { kind: 'text' });
    }
  };
  const parts = text.split(LINES);
  for (let at = 0; at < parts.length; at += 2) {
    ending = parts[at - 1] ?? '';
    let line: Line = { text: parts[at] ?? '', column: 0 };
    let matched = 0;
    for (const container of stack) {
      const next = continues(container, line);
      if (!next) break;
      line = next;
      matched++;
    }
    const exited = matched < stack.length;
    if (exited) {
      if (leaf?.kind === 'text' && !starts(line)) {
        if (TAG.test(line.text)) leaf = { kind: 'html', end: undefined };
        continue;
      }
      close();
      stack.length = matched;
    }
    if (inside(line)) continue;
    for (
      let open = opens(line, leaf !== undefined && leaf.kind !== 'loose');
      open;
      open = opens(line, false)
    ) {
      close();
      stack.push(open.container);
      line = open.rest;
    }
    begin(line, exited);
  }
  close();
  return blocks;
}

function textsOf(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) =>
    block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []
  );
}

function oldest(keys: readonly string[]): string[] {
  return keys
    .flatMap((key) => {
      const ref = dipRef(key);
      return ref ? [{ key, ref }] : [];
    })
    .sort((a, b) => a.ref.entry - b.ref.entry || a.ref.index - b.ref.index)
    .map((item) => item.key);
}

export interface DipBridgeOptions {
  harness: Harness;
  agents: Agents;
  licks: Licks;
  owner(agentId: string): string | undefined;
}

export type DipBridge = ReturnType<typeof dipBridge>;

export function withDips(runtime: SprinklesRuntime, dips: DipBridge): SprinklesRuntime {
  return {
    ...runtime,
    send(id, payload, using) {
      const dip = dipRef(id);
      return dip ? dips.send(dip, payload, using) : runtime.send(id, payload, using);
    },
    call(id, method, args, using) {
      const dip = dipRef(id);
      return dip ? dips.call(dip, method, args, using) : runtime.call(id, method, args, using);
    },
  };
}

export function dipBridge(options: DipBridgeOptions) {
  const { harness, agents, licks } = options;
  const blockOf = async (ref: DipRef, using: Context): Promise<string | undefined> => {
    const conversation = await agents.conversation(ref.agentId, using);
    if (!conversation) return undefined;
    const at = ref.entry as EntryId;
    const page = await conversation.entries(
      { minEntryId: at, maxEntryId: at },
      1,
      undefined,
      using
    );
    const entry = page.items[0];
    const model = entry?.model?.[0];
    if (!entry || !model || Number(entry.id) !== ref.entry) return undefined;
    const said =
      entry.kind === 'pi.assistant' || (entry.kind === 'slicc.v6' && model.role === 'assistant');
    if (!said || STOPPED.has(String((model as { stopReason?: unknown }).stopReason)))
      return undefined;
    const block = textsOf(model.content).flatMap(shtmlBlocks)[ref.index];
    return block?.closed ? block.html : undefined;
  };
  return {
    async send(ref: DipRef, payload: DipPayload, using: Context): Promise<{ delivered: boolean }> {
      const owner = options.owner(ref.agentId);
      const html = owner ? await blockOf(ref, using) : undefined;
      if (!owner || html === undefined) return { delivered: false };
      await licks.deliver(
        {
          channel: 'sprinkle',
          source: `dip:e${ref.entry}/${ref.index}`,
          title: describe('Dip', html).title,
          text: payload.action || '(no action)',
          ...(payload.data === null ? {} : { body: JSON.stringify(payload.data, null, 2) }),
          target: targetOf(owner),
        },
        using
      );
      return { delivered: true };
    },
    async call(
      ref: DipRef,
      method: string,
      args: readonly unknown[],
      using: Context
    ): Promise<JsonValue> {
      if (method !== 'getState' && method !== 'setState') throw new Error(NO_DIP_FILES);
      const id = dipId(ref);
      if ((await blockOf(ref, using)) === undefined) throw new Error(`there is no dip ${id}`);
      if (method === 'getState')
        return (await harness.snapshot(SprinklesDoc, using))?.state[id] ?? null;
      const value = (args[0] ?? null) as JsonValue;
      if (new TextEncoder().encode(JSON.stringify(value)).length > DIP_STATE_BYTES)
        throw new Error(`A dip keeps at most ${DIP_STATE_BYTES / 1024} KB of state.`);
      await harness.commit(async (tx) => {
        const { state } = await tx.doc(SprinklesDoc);
        if (value === null) delete state[id];
        else state[id] = value;
        const dips = oldest(Object.keys(state));
        for (const old of dips.slice(0, Math.max(0, dips.length - DIP_STATES))) delete state[old];
      }, using);
      return null;
    },
  };
}
