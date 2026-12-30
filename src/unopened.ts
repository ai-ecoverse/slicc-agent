import { SessionFailed } from '@earendil-works/pi-durable';

const CORRUPT = 11;
const FULL = 13;
const NOT_A_DATABASE = 26;

function rootOf(error: unknown): unknown {
  if (error instanceof AggregateError) return rootOf(error.errors[0]);
  if (error instanceof SessionFailed) return rootOf(error.cause);
  return error;
}

const codeOf = (error: unknown): number | undefined => {
  const code = (error as { resultCode?: unknown } | undefined)?.resultCode;
  return typeof code === 'number' ? code & 0xff : undefined;
};

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const fromStorage = (error: unknown): boolean =>
  error instanceof SessionFailed || codeOf(rootOf(error)) !== undefined;

export const hasDamage = (error: unknown): boolean => codeOf(rootOf(error)) === CORRUPT;

function told(root: unknown): string {
  const code = codeOf(root);
  if (code === CORRUPT || code === NOT_A_DATABASE)
    return "SLICC can't read your conversations because their database is damaged. SLICC left it as it is. Report this before you clear this site's data: clearing deletes the conversations for good.";
  if (code === FULL || (root as { name?: unknown } | undefined)?.name === 'QuotaExceededError')
    return "SLICC couldn't open your conversations because the browser has no storage space left. They are still stored. Free up some space, then reload the page.";
  return "SLICC couldn't open your conversations, but they are still stored. Reload the page to try again.";
}

export class Unopened extends Error {
  constructor(cause: unknown) {
    const root = rootOf(cause);
    super(`${told(root)} (${messageOf(root)})`, { cause });
    this.name = 'Unopened';
  }
}

export const startFailure = (error: unknown): string =>
  error instanceof Unopened
    ? error.message
    : `SLICC's agent couldn't start. Reload the page to try again. (${messageOf(error)})`;
