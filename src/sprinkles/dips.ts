import type { Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type {
  Conversation,
  Cursor,
  EntryId,
  EntryRecord,
  Harness,
} from '@earendil-works/pi-durable';
import type { Agents } from '../agents.ts';
import { TAINTED_KIND } from '../guests/attribution.ts';
import { distinctTaints, type InheritedTaint, markedTaints } from '../guests/guard.ts';
import type { Licks } from '../licks/licks.ts';
import { targetOf } from './bridge.ts';
import type { SprinklesRuntime } from './index.ts';
import { describe, SprinklesDoc } from './sprinkles.ts';

export const DIP_STATE_BYTES = 64 * 1024;
export const DIP_STATES = 200;
export const DIP_LICK_BYTES = 16 * 1024;
export const DIP_LICKS = 12;
export const AGENT_DIP_LICKS = 30;
export const NO_DIP_FILES =
  'A dip can only lick and keep state. For files or cgi-bin, make it a sprinkle in /home/sprinkles.';
const MINUTE = 60_000;
const PAGE = 100;
const SCANNED = 1000;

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
const DECODED = /\\([!-/:-@[-`{-~])|&#(?:([0-9]{1,7})|[xX]([0-9a-fA-F]{1,6}));|&equals;/g;
const DIPS = new Set(['shtml', 'shtml=composer', 'shtml=toolbar']);
const BLANK = /^[ \t]*$/;
const ITEM = /^(?:[-+*]|([0-9]{1,9})[.)])(?=[ \t]|$)/;
const RULE = /^([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const HEADING = /^#{1,6}(?:[ \t]|$)/;
const SETEXT = /^(?:=+|-+)[ \t]*$/;
const FENCE = /^(`{3,}|~{3,})(.*)$/;
const CLOSES = /^(`{3,}|~{3,})[ \t]*$/;
const CELLS = /\||(?:\\[\\|]|[^ \t|])+/g;
const DELIMITER = /^(?=.*[|:])(?:\|[ \t]*)?:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*(?:\|[ \t]*)?$/;
const TAG =
  /^(?:<[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:[^ \t"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t]*\/?>|<\/[A-Za-z][A-Za-z0-9-]*[ \t]*>)[ \t]*$/;
const HTML: readonly (readonly [RegExp, RegExp | undefined, RegExp?])[] = [
  [/^<(?:pre|script|style|textarea)(?=[ \t>]|$)/i, /<\/(?:pre|script|style|textarea)>/i],
  [/^<!--/, /-->/, /^-*>|-->/],
  [/^<\?/, /\?>/, /^>|\?>/],
  [/^<![A-Za-z]/, />/],
  [/^<!\[CDATA\[/, /(?:^|[^\]])(?:\]\])+>/],
  [
    /^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?=[ \t>]|\/>|$)/i,
    undefined,
  ],
];

interface Line {
  text: string;
  column: number;
}

type Container = { quote: true } | { width: number; blank: 0 | 1 | 2 };

type Leaf =
  | { kind: 'text' | 'code' | 'loose' | 'done' | 'table' }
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

function lead(line: Line): Line | undefined {
  const width = indent(line);
  return width < 4 ? skip(line, width) : undefined;
}

function bare(line: Line): string {
  return lead(line)?.text ?? '';
}

function continues(container: Container, line: Line): Line | undefined {
  if ('quote' in container) {
    const start = lead(line);
    return start?.text[0] === '>' ? skip(past(start, 1), 1) : undefined;
  }
  if (BLANK.test(line.text)) {
    if (container.blank) container.blank = 2;
    return skip(line, container.width);
  }
  if (container.blank === 2) return undefined;
  container.blank = 0;
  return indent(line) >= container.width ? skip(line, container.width) : undefined;
}

function opens(line: Line, interrupt: boolean): { container: Container; rest: Line } | undefined {
  const start = lead(line);
  if (!start) return undefined;
  if (start.text[0] === '>') return { container: { quote: true }, rest: skip(past(start, 1), 1) };
  const item = RULE.test(start.text) ? null : ITEM.exec(start.text);
  if (!item) return undefined;
  const after = past(start, item[0].length);
  const blank = BLANK.test(after.text);
  if (interrupt && (blank || (item[1] !== undefined && Number(item[1]) !== 1))) return undefined;
  const gap = blank || indent(after) >= 5 ? 1 : indent(after);
  const rest = blank ? { text: '', column: after.column + 1 } : skip(after, gap);
  return { container: { width: after.column - line.column + gap, blank: blank ? 1 : 0 }, rest };
}

function fenceOf(line: Line): Leaf | undefined {
  const fence = FENCE.exec(bare(line));
  if (!fence || (fence[1]?.[0] === '`' && fence[2]?.includes('`'))) return undefined;
  const [, mark = '', info = ''] = fence;
  return { kind: 'fence', mark, indent: indent(line), shtml: DIPS.has(langOf(info)), lines: [] };
}

function langOf(info: string): string {
  return (LANG.exec(info)?.[1] ?? '').replace(
    DECODED,
    (match, escaped, decimal, hex) =>
      escaped ??
      (match === '&equals;'
        ? '='
        : String.fromCharCode(Math.min(Number.parseInt(decimal ?? hex, decimal ? 10 : 16), 0xfffd)))
  );
}

function htmlOf(line: Line, interrupt: boolean): Leaf | undefined {
  const text = bare(line);
  for (const [start, end, first = end] of HTML) {
    const open = start.exec(text);
    if (open)
      return first?.test(text.slice(open[0].length)) ? { kind: 'done' } : { kind: 'html', end };
  }
  return !interrupt && TAG.test(text) ? { kind: 'html', end: undefined } : undefined;
}

function headerOf(line: Line): { cells: number; tag: boolean } | undefined {
  const text = lead(line)?.text;
  if (text === undefined) return undefined;
  let seen = text[0] !== '|';
  let cells = 0;
  let tokens = seen ? 1 : 0;
  for (const token of text.match(CELLS) ?? []) {
    tokens++;
    if (seen) cells++;
    seen = token === '|';
  }
  return tokens > 1 ? { cells, tag: TAG.test(text) } : undefined;
}

function delimiterOf(line: Line): number | undefined {
  const text = bare(line);
  return DELIMITER.test(text) ? text.match(/-+/g)?.length : undefined;
}

function starts(line: Line): boolean {
  const text = bare(line);
  return (
    BLANK.test(line.text) ||
    RULE.test(text) ||
    HEADING.test(text) ||
    !!opens(line, false) ||
    !!fenceOf(line) ||
    !!htmlOf(line, true)
  );
}

function matchOf(stack: readonly Container[], start: Line): { line: Line; matched: number } {
  let line = start;
  let matched = 0;
  for (const container of stack) {
    const next = continues(container, line);
    if (!next) break;
    line = next;
    matched++;
  }
  return { line, matched };
}

export function shtmlBlocks(text: string): ShtmlBlock[] {
  const blocks: ShtmlBlock[] = [];
  const stack: Container[] = [];
  let leaf: Leaf | undefined;
  let header: { cells: number; tag: boolean } | undefined;
  let ending = '';
  const close = (closed = false): void => {
    if (leaf?.kind === 'fence' && leaf.shtml) blocks.push({ html: leaf.lines.join(''), closed });
    leaf = undefined;
  };
  const inside = (line: Line): boolean => {
    if (leaf?.kind === 'fence') {
      const end = CLOSES.exec(bare(line))?.[1];
      if (end?.[0] === leaf.mark[0] && end.length >= leaf.mark.length) close(true);
      else leaf.lines.push((leaf.lines.length ? ending : '') + skip(line, leaf.indent).text);
      return true;
    }
    if (leaf?.kind === 'html') {
      if (leaf.end ? leaf.end.test(line.text) : BLANK.test(line.text)) leaf = undefined;
      return true;
    }
    if (leaf?.kind !== 'code' && leaf?.kind !== 'loose') return false;
    if (BLANK.test(line.text)) return true;
    if (indent(line) < 4) return false;
    leaf = { kind: 'code' };
    return true;
  };
  const begin = (line: Line, exited: boolean): void => {
    const text = bare(line);
    const ends = BLANK.test(line.text) || RULE.test(text) || HEADING.test(text);
    if (ends || (leaf?.kind === 'text' && SETEXT.test(text))) close();
    else if (indent(line) >= 4 && leaf?.kind !== 'text') leaf = { kind: exited ? 'loose' : 'code' };
    else {
      const next = fenceOf(line) ?? htmlOf(line, leaf?.kind === 'text');
      if (next) close();
      leaf =
        next?.kind === 'done'
          ? undefined
          : (next ?? (leaf?.kind === 'table' ? leaf : { kind: 'text' }));
    }
  };
  const lazy = (line: Line): void => {
    if (TAG.test(bare(line))) leaf = { kind: 'html', end: undefined };
    else header = headerOf(line);
  };
  const open = (start: Line): Line | undefined => {
    const interrupt = leaf?.kind === 'text' || leaf?.kind === 'code';
    let line: Line | undefined;
    for (let found = opens(start, interrupt); found; found = opens(line ?? start, interrupt)) {
      close();
      stack.push(found.container);
      line = found.rest;
    }
    return line;
  };
  const parts = text.split(LINES);
  for (let at = 0; at < parts.length; at += 2) {
    ending = parts[at - 1] ?? '';
    const head = header;
    header = undefined;
    const matching = matchOf(stack, { text: parts[at] ?? '', column: 0 });
    const exited = matching.matched < stack.length;
    const row = leaf?.kind === 'table';
    if (exited && leaf?.kind === 'text' && !starts(matching.line)) {
      lazy(matching.line);
      continue;
    }
    if (exited) close();
    stack.length = matching.matched;
    if (inside(matching.line)) continue;
    const opened = open(matching.line);
    const line = opened ?? matching.line;
    if (head && !exited && !opened && delimiterOf(line) === head.cells) {
      leaf = head.tag ? { kind: 'html', end: undefined } : { kind: 'table' };
      continue;
    }
    const loose = exited && !opened;
    begin(line, loose);
    if (leaf?.kind === 'text' && !(row && loose)) header = headerOf(line);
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
  now?: () => number;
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

function said(entry: EntryRecord | undefined): boolean {
  const model = entry?.model?.[0];
  return (
    entry?.kind === 'pi.assistant' || (entry?.kind === 'slicc.v6' && model?.role === 'assistant')
  );
}

async function taintsBefore(
  conversation: Conversation,
  entry: number,
  using: Context
): Promise<InheritedTaint[] | undefined> {
  const found: InheritedTaint[] = [];
  let cursor: Cursor | undefined;
  for (let seen = 0; seen < SCANNED && entry > 1; ) {
    const query = { maxEntryId: (entry - 1) as EntryId, order: 'descending' as const };
    const page = await conversation.entries(query, PAGE, cursor, using);
    for (const item of page.items) {
      if (said(item)) return distinctTaints(found);
      const taints = item.kind === TAINTED_KIND ? markedTaints(item.data) : [];
      if (!taints) return undefined;
      found.push(...taints);
    }
    if (!page.next) return distinctTaints(found);
    cursor = page.next;
    seen += page.items.length;
  }
  return entry > 1 ? undefined : [];
}

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

export function dipBridge(options: DipBridgeOptions) {
  const { harness, agents, licks } = options;
  const now = options.now ?? Date.now;
  const sent = new Map<string, number[]>();
  const take = (at: number, limits: readonly (readonly [string, number, string])[]) => {
    for (const [key, times] of sent) {
      const kept = times.filter((time) => at - time < MINUTE);
      if (kept.length) sent.set(key, kept);
      else sent.delete(key);
    }
    const over = limits.find(([key, most]) => (sent.get(key)?.length ?? 0) >= most);
    if (over) throw new Error(over[2]);
    for (const [key] of limits) sent.set(key, [...(sent.get(key) ?? []), at]);
  };
  const blockOf = async (
    ref: DipRef,
    using: Context
  ): Promise<{ html: string; conversation: Conversation } | undefined> => {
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
    if (!entry || !model || Number(entry.id) !== ref.entry || !said(entry)) return undefined;
    if (STOPPED.has(String((model as { stopReason?: unknown }).stopReason))) return undefined;
    const block = textsOf(model.content).flatMap(shtmlBlocks)[ref.index];
    return block?.closed ? { html: block.html, conversation } : undefined;
  };
  return {
    async send(ref: DipRef, payload: DipPayload, using: Context): Promise<{ delivered: boolean }> {
      const id = dipId(ref);
      if (bytes({ action: payload.action, data: payload.data }) > DIP_LICK_BYTES)
        throw new Error(`a dip's lick carries at most ${DIP_LICK_BYTES / 1024} KB`);
      const owner = options.owner(ref.agentId);
      const found = owner ? await blockOf(ref, using) : undefined;
      if (!owner || !found) throw new Error(`there is no dip ${id}`);
      const taints = await taintsBefore(found.conversation, ref.entry, using);
      if (!taints)
        throw new Error(
          `${id} is in a reply a guest shaped, and its guest taints weren't kept, so it can't lick`
        );
      take(now(), [
        [id, DIP_LICKS, `this dip already sent ${DIP_LICKS} licks in the last minute, so wait`],
        [
          `agent:${ref.agentId}`,
          AGENT_DIP_LICKS,
          `this agent already got ${AGENT_DIP_LICKS} dip licks in the last minute, so wait`,
        ],
      ]);
      await licks.deliver(
        {
          channel: 'sprinkle',
          source: `dip:e${ref.entry}/${ref.index}`,
          title: describe('Dip', found.html).title,
          text: payload.action || '(no action)',
          ...(payload.data === null ? {} : { body: JSON.stringify(payload.data, null, 2) }),
          target: targetOf(owner),
          ...(taints.length ? { taints } : {}),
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
      if (bytes(value) > DIP_STATE_BYTES)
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
