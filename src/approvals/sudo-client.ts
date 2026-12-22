import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context';
import { type Client, openClient } from '../client.ts';
import type { CaptureReply } from '../guests/capture.ts';
import { AgentSudoService, SUDO_METHODS } from '../services.ts';
import { bound, type Remote } from '../serving.ts';
import type { State } from '../state.ts';
import type { PortEndpoint } from '../wire.ts';
import { attributed, guestTagged, started, UNATTRIBUTED } from './attributed.ts';
import { personal } from './people.ts';
import { EXPIRED, REASONS } from './reasons.ts';
import type { Approval } from './record.ts';
import type { AgentSudo, SudoAnswer, SudoDenial, SudoReply, SudoRequest } from './sudo.ts';

export interface ApproveOptions {
  signal?: AbortSignal;
  where?: string;
}

export const UNAVAILABLE = "The agent can't take this sudo request.";

export const unavailable = (cause?: unknown): Error =>
  Object.assign(new Error(UNAVAILABLE), { code: 'EAGAIN', ...(cause ? { cause } : {}) });

const missing = () => () => Promise.reject(unavailable());

export function answerOf(item: Approval | undefined): SudoAnswer | null {
  if (!item || item.state === 'pending') return null;
  return item.state === 'approved' && item.answer ? item.answer : 'deny';
}

export const JUDGE_DENIED = 'sudo: denied by the approval judge';

export const NO_TIMESTAMP =
  "sudo: SLICC can't tell who started this program, so it can't start a timestamp";

export const GUEST_TIMESTAMP = "sudo: a guest's run can't start a timestamp";

export const STOPPED = 'sudo: denied, and the owner stopped this turn';

export function replyOf(item: Approval | undefined, stamps = false): SudoReply | null {
  const answer = answerOf(item);
  if (answer === 'deny' && item?.reason === REASONS.stopped)
    return { answer: 'deny', message: STOPPED };
  const by = item?.decidedBy;
  const known = item?.requester.kind !== 'program' && !item?.requester.guests;
  if (stamps && known && answer !== null && answer !== 'deny' && by && personal(by))
    return { answer, timestamp: true };
  if (answer !== 'deny' || item?.state !== 'rejected' || item.decidedBy !== 'judge') return answer;
  const reason = item.verdict?.reason;
  const denial: SudoDenial = {
    answer: 'deny',
    message: reason ? `${JUDGE_DENIED}: ${reason}` : JUDGE_DENIED,
  };
  return denial;
}

function halted(stop: AbortSignal | undefined): Promise<never> {
  return new Promise((_, reject) => {
    if (stop?.aborted) reject(unavailable());
    stop?.addEventListener('abort', () => reject(unavailable()), { once: true });
  });
}

async function open(endpoint: PortEndpoint, stop: AbortSignal | undefined) {
  const stopped = halted(stop);
  stopped.catch(() => undefined);
  let client: Client | undefined;
  const opening = openClient(endpoint).then((made) => {
    client = made;
    if (stop?.aborted) void made.close();
    return made;
  });
  try {
    const made = await Promise.race([opening, stopped]);
    const [handle] = (await Promise.race([made.hold([AgentSudoService]), stopped])) as [Remote];
    if (!handle.granted.has('sudo')) throw unavailable();
    const sudo = bound<Omit<AgentSudo, 'approvals'>>(handle, SUDO_METHODS, missing);
    const ended = made.link.ended.then((reason) => {
      throw reason ?? new Error('the agent closed the link');
    });
    ended.catch(() => undefined);
    return {
      sudo,
      approvals: made.follow<Approval[]>(handle.approvals),
      ended,
      close: () => made.close(),
    };
  } catch (error) {
    void opening.then(
      (made) => made.close(),
      () => undefined
    );
    await client?.close();
    throw (error as { code?: unknown })?.code === 'EAGAIN' ? error : unavailable(error);
  }
}

function settled(
  approvals: State<Approval[]>,
  id: string,
  signals: { signal: AbortSignal | undefined; stop: AbortSignal | undefined; stamps: boolean },
  ended: Promise<never>
): Promise<{ answer: SudoReply; aborted: unknown }> {
  const { signal, stop, stamps } = signals;
  return new Promise((resolve) => {
    let off: () => void = () => undefined;
    let done = false;
    const finish = (answer: SudoReply, aborted: unknown = null) => {
      if (done) return;
      done = true;
      off();
      signal?.removeEventListener('abort', abort);
      stop?.removeEventListener('abort', halt);
      resolve({ answer, aborted });
    };
    const abort = () => finish('deny', signal?.reason ?? 'withdrawn');
    const halt = () => finish('deny');
    if (signal?.aborted) return abort();
    if (stop?.aborted) return halt();
    signal?.addEventListener('abort', abort, { once: true });
    stop?.addEventListener('abort', halt, { once: true });
    ended.catch(() => finish('deny'));
    off = approvals.subscribe((items) => {
      const answer = replyOf(
        items?.find((item) => item.id === id),
        stamps
      );
      if (answer) finish(answer);
    });
    if (done) off();
  });
}

export const WITHDRAW_MS = 5000;

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function timedOut(
  link: { approvals: State<Approval[]>; ended: Promise<never> },
  id: string,
  expiresAt: number
): Promise<unknown> {
  let off: () => void = () => undefined;
  const left = new Promise<void>((resolve) => {
    off = link.approvals.subscribe((items) => {
      if (answerOf(items?.find((item) => item.id === id))) resolve();
    });
  });
  const wait = Math.max(0, expiresAt - Date.now()) + WITHDRAW_MS;
  return Promise.race([left, link.ended.catch(() => undefined), delay(wait)]).finally(() => off());
}

export interface CaptureAsk {
  kind: string;
  options?: Record<string, unknown>;
  stamp?: Record<string, unknown>;
  label?: string;
}

const isEagain = (error: unknown) => (error as { code?: unknown })?.code === 'EAGAIN';

export async function askCapture(
  endpoint: PortEndpoint,
  request: CaptureAsk,
  options: ApproveOptions = {},
  stop?: AbortSignal
): Promise<CaptureReply> {
  if (!attributed(request)) throw unavailable();
  const { signal } = options;
  const link = await open(endpoint, stop);
  const ending = new AbortController();
  const end = () => ending.abort();
  signal?.addEventListener('abort', end, { once: true });
  stop?.addEventListener('abort', end, { once: true });
  const using = withAbortSignal(ending.signal, BACKGROUND_CONTEXT);
  try {
    if (signal?.aborted || stop?.aborted) return 'deny';
    const asked = link.sudo.capture(request, options.where ?? null, using);
    const gone = link.ended.catch(() => 'deny' as const);
    const halted = new Promise<'deny'>((resolve) =>
      ending.signal.addEventListener('abort', () => resolve('deny'), { once: true })
    );
    const answer = await Promise.race([asked, gone, halted]);
    if (answer === UNATTRIBUTED) throw unavailable();
    return answer;
  } catch (error) {
    if (isEagain(error)) throw error;
    return 'deny';
  } finally {
    signal?.removeEventListener('abort', end);
    stop?.removeEventListener('abort', end);
    await link.close();
  }
}

export async function askSudo(
  endpoint: PortEndpoint,
  request: SudoRequest,
  options: ApproveOptions = {},
  stop?: AbortSignal
): Promise<SudoReply> {
  const { signal } = options;
  const asked = { stamp: request };
  const guest = guestTagged(asked);
  const stamps = started(asked) && !guest;
  if (request.validate === true && !stamps)
    return { answer: 'deny', message: guest ? GUEST_TIMESTAMP : NO_TIMESTAMP };
  const link = await open(endpoint, stop);
  const ending = new AbortController();
  const end = () => ending.abort();
  signal?.addEventListener('abort', end, { once: true });
  stop?.addEventListener('abort', end, { once: true });
  try {
    if (signal?.aborted || stop?.aborted) return 'deny';
    const asked = await link.sudo
      .request(request, options.where ?? null, withAbortSignal(ending.signal, BACKGROUND_CONTEXT))
      .catch((error: unknown) => {
        if (ending.signal.aborted) return null;
        throw error;
      });
    if (!asked) {
      const key = typeof request.id === 'string' ? request.id : '';
      if (key && !stop?.aborted)
        await Promise.race([
          link.sudo.withdraw(key, String(signal?.reason ?? 'withdrawn'), BACKGROUND_CONTEXT),
          delay(WITHDRAW_MS),
        ]);
      return 'deny';
    }
    if (asked.id === null) throw new Error(asked.error);
    const signals = { signal, stop, stamps: request.timestamp === true && stamps };
    const { answer, aborted } = await settled(link.approvals, asked.id, signals, link.ended);
    if (aborted === EXPIRED) await timedOut(link, asked.id, request.expiresAt);
    else if (aborted)
      await Promise.race([
        link.sudo.withdraw(asked.id, String(aborted), BACKGROUND_CONTEXT),
        delay(WITHDRAW_MS),
      ]);
    return answer;
  } finally {
    signal?.removeEventListener('abort', end);
    stop?.removeEventListener('abort', end);
    await link.close();
  }
}
