import { argumentsOf, callText } from './arguments.ts';
import type { Approval, ApprovalDraft, CaptureDetail, GuestToolDetail } from './record.ts';

export const UNTRUSTED_LIMIT = 4000;
export const TOO_LONG = 'the request is too long for the judge to read whole';
export const TOO_LONG_COMMAND = 'the command is too long for the judge to read whole';
export const UNREADABLE = "the call's arguments can't be read for the judge";
export const NOT_SHOWN = "the request couldn't be shown to the judge whole";
export const RENDERING = 1;

type Readable = Approval | ApprovalDraft;

function sudoText(detail: Extract<Approval, { kind: 'sudo' }>['detail']): string {
  const paths = Object.entries(detail.rootOnly ?? {}).map(
    ([path, only]) => `path ${JSON.stringify(path)}: ${only ? 'root-only' : 'changeable'}`
  );
  return [
    detail.command,
    `target: ${JSON.stringify(detail.target ?? 'root')}`,
    ...(detail.cwd === undefined ? [] : [`cwd: ${JSON.stringify(detail.cwd)}`]),
    ...paths,
  ].join('\n');
}

function captureText(detail: CaptureDetail): string {
  return [
    `program: ${JSON.stringify(detail.program)}`,
    ...(detail.device === undefined ? [] : [`device: ${JSON.stringify(detail.device)}`]),
  ].join('\n');
}

function callOf(detail: GuestToolDetail): string {
  const args = argumentsOf(detail.arguments);
  return `${detail.tool}: ${args ? callText(detail.tool, args) : detail.summary}`;
}

export function untrustedOf(item: Readable): string {
  if (item.kind === 'guest-message') return item.detail.text;
  if (item.kind === 'guest-tool' || item.kind === 'owner-tool') return callOf(item.detail);
  if (item.kind === 'capture') return captureText(item.detail);
  if (item.kind === 'extension')
    return `${item.detail.name}@${item.detail.version}: ${item.detail.registers}`;
  return sudoText(item.detail);
}

export function unreadOf(item: Readable): string | undefined {
  if (item.cut) return NOT_SHOWN;
  if (
    (item.kind === 'guest-tool' || item.kind === 'owner-tool') &&
    !argumentsOf(item.detail.arguments)
  )
    return UNREADABLE;
  if (item.kind === 'capture' && item.detail.clipped) return TOO_LONG;
  if (untrustedOf(item).length <= UNTRUSTED_LIMIT) return undefined;
  return item.kind === 'sudo' ? TOO_LONG_COMMAND : TOO_LONG;
}

export const readWhole = (item: Readable): boolean => unreadOf(item) === undefined;

export function fenceKept(before: unknown, after: unknown): boolean {
  if (typeof before !== 'string' || typeof after !== 'string') return false;
  const open = before.slice(0, before.indexOf('\n'));
  const close = `</${open.slice(1)}`;
  if (!/^<untrusted-\w+>$/.test(open) || !before.endsWith(`\n${close}`)) return false;
  if (!after.startsWith(`${open}\n`) || !after.endsWith(`\n${close}`)) return false;
  const inner = after.slice(open.length + 1, after.length - close.length - 1);
  return inner.length <= UNTRUSTED_LIMIT && !inner.includes(open.slice(1, -1));
}

export const longReason = (unread: string): boolean =>
  unread === TOO_LONG || unread === TOO_LONG_COMMAND;
