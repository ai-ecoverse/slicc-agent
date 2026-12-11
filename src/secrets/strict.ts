import type {
  Api,
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Model,
  Provider,
  ProviderStreams,
  StreamOptions,
} from '@earendil-works/pi-ai';
import { lazyStream } from '@earendil-works/pi-ai/api/lazy';

export const STRICT_HEADER = 'x-slicc-strict';
export const STRICT_UNTAKEN =
  "The request couldn't be checked whole on its way out, so its answer wasn't taken";

type Outcome = 'checked' | 'refused';
type Seen = { checked: number; refused: number; session?: string };
type Refuse = () => Promise<unknown>;

const KEPT = 1024;
const calls = new Map<string, Seen>();
const sessions = new Map<string, Refuse>();

function kept<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > KEPT) map.delete(map.keys().next().value as string);
}

const passing = (seen: Seen | undefined): boolean =>
  seen !== undefined && seen.checked > 0 && seen.refused === 0;

export function strictCall(session?: string) {
  const nonce = crypto.randomUUID().replaceAll('-', '');
  kept(calls, nonce, { checked: 0, refused: 0, ...(session === undefined ? {} : { session }) });
  return {
    headers: { [STRICT_HEADER]: nonce } as Record<string, string>,
    refused: (): boolean => (calls.get(nonce)?.refused ?? 0) > 0,
    settle(): { passed: boolean; refused: boolean } {
      const seen = calls.get(nonce);
      calls.delete(nonce);
      return { passed: passing(seen), refused: (seen?.refused ?? 0) > 0 };
    },
    async run<T>(work: () => Promise<T>): Promise<{ value: T; passed: boolean }> {
      try {
        const value = await work();
        return { value, passed: passing(calls.get(nonce)) };
      } finally {
        calls.delete(nonce);
      }
    },
  };
}

export const strictNonce = (value: string): string | null => (calls.has(value) ? value : null);

export function strictSeen(nonce: string, outcome: Outcome): void {
  const seen = calls.get(nonce);
  if (seen) seen[outcome] += 1;
}

export function strictSession(session: string, refuse: Refuse): void {
  kept(sessions, session, refuse);
}

export const strictLive = (session: string): boolean =>
  [...calls.values()].some((seen) => seen.session === session);

export function strictRefuse(session: string): void {
  for (const seen of calls.values()) if (seen.session === session) seen.refused += 1;
}

type Decide = (message: AssistantMessage) => Promise<AssistantMessage>;

function decided(stream: AssistantMessageEventStream, decide: Decide) {
  let taken: Promise<AssistantMessage> | undefined;
  const take = (message: AssistantMessage) => {
    taken ??= decide(message);
    return taken;
  };
  return {
    async *[Symbol.asyncIterator](): AsyncGenerator<AssistantMessageEvent> {
      for await (const event of stream) {
        if (event.type !== 'done' && event.type !== 'error') {
          yield event;
          continue;
        }
        const message = event.type === 'done' ? event.message : event.error;
        const sent = await take(message);
        yield sent === message ? event : { type: 'error', reason: 'error', error: sent };
      }
    },
    result: async () => take(await stream.result()),
  };
}

function strictStream<O extends StreamOptions>(
  model: Model<Api>,
  options: O | undefined,
  call: (options: O | undefined) => AssistantMessageEventStream
): AssistantMessageEventStream {
  const session = options?.sessionId;
  const refuse = session === undefined ? undefined : sessions.get(session);
  if (!refuse) return call(options);
  const strict = strictCall(session);
  const onPayload = async (payload: unknown, at: Model<Api>) => {
    const next = await options?.onPayload?.(payload, at);
    if (strict.refused()) throw new Error(STRICT_UNTAKEN);
    return next;
  };
  const headers = { ...options?.headers, ...strict.headers };
  const given = { ...options, headers, onPayload } as O;
  const signal = options?.signal;
  const inner = lazyStream(model, async () => call(given), undefined, signal);
  const decide: Decide = async (message) => {
    const { passed, refused } = strict.settle();
    if (passed) return message;
    if (!refused && (message.stopReason === 'error' || message.stopReason === 'aborted'))
      return message;
    await refuse().catch(() => undefined);
    return { ...message, content: [], stopReason: 'error', errorMessage: STRICT_UNTAKEN };
  };
  return lazyStream(model, async () => decided(inner, decide), undefined, signal);
}

export function strictProvider(provider: Provider): Provider {
  const streams: Pick<ProviderStreams, 'stream' | 'streamSimple'> = {
    stream: (model, context, options) =>
      strictStream(model, options, (given) => provider.stream(model, context, given)),
    streamSimple: (model, context, options) =>
      strictStream(model, options, (given) => provider.streamSimple(model, context, given)),
  };
  return { ...provider, ...streams };
}
