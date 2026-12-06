import {
  awaitWithContext,
  BACKGROUND_CONTEXT,
  withAbortSignal,
} from '@earendil-works/chord/context';
import { type HeaderList, headerList } from '../net.ts';
import { KEY_COLLISION, scrubHold, scrubTexts, scrubValues } from './scrub.ts';
import { STRICT_HEADER, strictNonce, strictSeen } from './strict.ts';
import { type RefreshTarget, type Vault, VaultRefusal } from './vault.ts';
import type { ErrorCode, OAuthConfig, OutgoingRequest } from './vault-types.ts';

type Fetch = typeof fetch;

type Port = Pick<Vault, 'connected' | 'model' | 'mcp' | 'refresh' | 'grant'>;

export type ModelRoute = (request: Request) => string | null | undefined;

interface Op {
  prepare(request: OutgoingRequest): Promise<OutgoingRequest>;
  refresh?(): Promise<unknown>;
  strict?: string | null;
}

const BODYLESS = new Set(['GET', 'HEAD']);
const MIN_PART = 8;
export const HOPS = 5;
export const MOVED = new Set([301, 302, 303, 307, 308]);
const BODY_HEADERS = new Set([
  'content-encoding',
  'content-language',
  'content-location',
  'content-type',
]);

export function absent(vault: Pick<Vault, 'connected'>): boolean {
  return !vault.connected;
}

export async function outgoing(request: Request, headers: HeaderList): Promise<OutgoingRequest> {
  const body = BODYLESS.has(request.method)
    ? undefined
    : new Uint8Array(await request.arrayBuffer());
  return {
    method: request.method,
    url: request.url,
    headers,
    ...(body ? { body } : {}),
  };
}

export function refusal(error: unknown): Response {
  const code = error instanceof VaultRefusal ? error.code : undefined;
  const status = code === 'EACCES' ? 403 : code === 'EINVAL' ? 400 : 503;
  const text = error instanceof Error ? error.message : String(error);
  return new Response(text, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}

async function prepared(op: Op, request: OutgoingRequest): Promise<OutgoingRequest> {
  try {
    return await op.prepare(request);
  } catch (error) {
    if (error instanceof VaultRefusal && error.code === 'EAGAIN') return op.prepare(request);
    throw error;
  }
}

function added(original: OutgoingRequest, ready: OutgoingRequest): string[] {
  const sent = new Set(original.headers.map(([, value]) => value));
  return ready.headers.map(([, value]) => value).filter((value) => !sent.has(value));
}

function filled(original: OutgoingRequest, ready: OutgoingRequest): string[] {
  const values = added(original, ready);
  if (ready.url !== original.url) values.push(ready.url, decodeURIComponent(ready.url));
  return values.flatMap((value) => [
    value,
    ...value.split(/[\s=&?]+/).filter((part) => part.length >= MIN_PART),
  ]);
}

export function safeError(error: unknown, original: OutgoingRequest, ready: OutgoingRequest) {
  if (
    error instanceof DOMException &&
    (error.name === 'AbortError' || error.name === 'TimeoutError')
  )
    return error;
  const text = error instanceof Error ? error.message : String(error);
  const parts = filled(original, ready);
  const shown = parts.some((part) => text.includes(part)) ? 'the request failed' : text;
  return new TypeError(`${ready.method} ${new URL(ready.url).origin}: ${shown}`);
}

async function sent(
  inner: Fetch,
  request: Request,
  original: OutgoingRequest,
  ready: OutgoingRequest,
  redirect: RequestRedirect
) {
  const init: RequestInit = {
    method: ready.method,
    headers: ready.headers,
    signal: request.signal,
    redirect,
    credentials: request.credentials,
    ...(ready.body === undefined ? {} : { body: ready.body as BodyInit }),
  };
  try {
    return await inner(ready.url, init);
  } catch (error) {
    throw safeError(error, original, ready);
  }
}

function moved(response: Response): boolean {
  return (
    response.type === 'opaqueredirect' ||
    (MOVED.has(response.status) && response.headers.has('location'))
  );
}

export function nextHop(current: OutgoingRequest, response: Response): OutgoingRequest | undefined {
  const target = URL.parse(response.headers.get('location') as string, current.url);
  if (!target || target.username || target.password) return undefined;
  const across = target.origin !== new URL(current.url).origin;
  const kept = current.headers.filter(
    ([name]) => !across || name.toLowerCase() !== 'authorization'
  );
  const { body, ...head } = current;
  const toGet =
    response.status === 303
      ? !BODYLESS.has(current.method)
      : response.status < 303 && current.method === 'POST';
  if (!toGet) return { ...current, url: target.href, headers: kept };
  const headers = kept.filter(([name]) => !BODY_HEADERS.has(name.toLowerCase()));
  return { ...head, method: 'GET', url: target.href, headers };
}

function followed(current: OutgoingRequest, response: Response): OutgoingRequest | undefined {
  if (response.type === 'opaqueredirect') return undefined;
  const next = nextHop(current, response);
  return next && new URL(next.url).origin === new URL(current.url).origin ? next : undefined;
}

function unfollowed(url: string): Response {
  const { origin } = new URL(url);
  return refusal(
    new VaultRefusal(
      'EACCES',
      `${origin} redirected a request that holds a credential, so it wasn't followed`
    )
  );
}

async function preparedFor(op: Op, current: OutgoingRequest): Promise<OutgoingRequest | Response> {
  try {
    return await prepared(op, current);
  } catch (error) {
    if (op.strict) strictSeen(op.strict, 'refused');
    return refusal(error);
  }
}

async function hopOf(
  op: Op,
  current: OutgoingRequest,
  response: Response,
  passed: boolean,
  hops: number
): Promise<OutgoingRequest | Response> {
  if (passed && !op.strict) return response;
  await response.body?.cancel().catch(() => undefined);
  if (op.strict) {
    strictSeen(op.strict, 'refused');
    return refusal(new VaultRefusal('EACCES', STRICT_MOVED));
  }
  const next = hops < HOPS ? followed(current, response) : undefined;
  return next ?? unfollowed(current.url);
}

async function through(
  op: Op,
  inner: Fetch,
  request: Request,
  headers: HeaderList,
  loose = false
): Promise<Response> {
  let current = await outgoing(request, headers);
  let refreshed = false;
  let hops = 0;
  for (;;) {
    const ready = await preparedFor(op, current);
    if (ready instanceof Response) return ready;
    const filled = ready.url !== current.url || !!added(current, ready).length;
    const held = loose || request.redirect === 'manual' || filled || Boolean(op.strict);
    const response = await sent(inner, request, current, ready, held ? 'manual' : request.redirect);
    if (held && moved(response)) {
      const next = await hopOf(op, current, response, loose && !filled, hops);
      if (next instanceof Response) return next;
      current = next;
      hops += 1;
      continue;
    }
    if (response.status !== 401 || refreshed || !op.refresh) return response;
    refreshed = true;
    if (
      !(await op.refresh().then(
        () => true,
        () => false
      ))
    )
      return response;
    await response.body?.cancel().catch(() => undefined);
  }
}

export const NOT_JSON =
  "A keyless model request isn't JSON, so it can't be scrubbed, and it wasn't sent";
export const HEAD_HIT =
  "A keyless model request carries a value in its method, address or headers, so it wasn't sent";
export const BODY_HIT =
  "A keyless model request still holds a value once scrubbed, so it wasn't sent";
export const UNDECODABLE =
  "A keyless model request has an address that can't be decoded, so it can't be scrubbed, and it wasn't sent";
export const WIDE =
  "A keyless model request has a header value that isn't ASCII, so it can't be scrubbed, and it wasn't sent";
export const UNSCRUBBABLE = "A keyless model request couldn't be scrubbed, so it wasn't sent";
export const UNSCRUBBED = "A keyless model request didn't go through the scrub, so it wasn't sent";
export const REDIRECTED = "A keyless model request was redirected, so it wasn't followed";
export const STRICT_HIT =
  "The scrub found a value in a request the judge read, on its way out, so it wasn't sent";
export const STRICT_UNROUTED =
  "A request the judge read goes to an address the scrub doesn't cover, so it wasn't sent";
export const STRICT_MOVED =
  "A request the judge read was answered with a redirect, so it wasn't followed";
export const STRICT_FORGED =
  "A request names a strict check the agent didn't start, so it wasn't sent";

class StrictRefusal extends VaultRefusal {
  constructor() {
    super('EINVAL', STRICT_HIT);
  }
}

type Strict = string | null;

type Marked = {
  input: RequestInfo | URL;
  init: RequestInit | undefined;
  strict: Strict;
  forged: boolean;
};

function unmarked(input: RequestInfo | URL, init: RequestInit | undefined): Marked {
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : []));
  const value = headers.get(STRICT_HEADER);
  if (value === null) return { input, init, strict: null, forged: false };
  headers.delete(STRICT_HEADER);
  const strict = strictNonce(value);
  return { input, init: { ...init, headers: [...headers] }, strict, forged: strict === null };
}

const NO_BODY = new Set([101, 204, 205, 304]);

function dropped(response: Response): Response {
  if (response.status < 200 || !response.headers.has(STRICT_HEADER)) return response;
  const headers = new Headers(response.headers);
  headers.delete(STRICT_HEADER);
  const body = NO_BODY.has(response.status) ? null : response.body;
  const { status, statusText } = response;
  return new Response(body, { status, statusText, headers });
}

const checkedSend =
  (send: (request: Request) => Promise<Response>): Send =>
  (request, strict) => {
    if (strict) strictSeen(strict, 'checked');
    return send(request);
  };

export const KEYLESS_KEY = 'local';

type Send = (request: Request, strict: Strict) => Promise<Response>;

const MARK = new RegExp(`^bearer\\s+${KEYLESS_KEY}$`, 'i');
const REFUSALS = new WeakSet<Response>();

let dispatch: Send | undefined;

export const keylessRefused = (response: Response): boolean => REFUSALS.has(response);

const until = <T>(work: Promise<T>, signal: AbortSignal): Promise<T> =>
  awaitWithContext(work, withAbortSignal(signal, BACKGROUND_CONTEXT));

function refused(code: ErrorCode | undefined, text: string): Response {
  return keptRefusal(refusal(new VaultRefusal(code, text)));
}

function strictRefused(strict: string, text = STRICT_HIT): Response {
  return refusedFor(strict, 'EINVAL', text);
}

function refusedFor(strict: Strict, code: ErrorCode | undefined, text: string): Response {
  if (strict) strictSeen(strict, 'refused');
  return refused(code, text);
}

function keptRefusal(response: Response): Response {
  REFUSALS.add(response);
  return response;
}

const carriesKey = (headers: HeaderList) =>
  headers.some(
    ([name, value]) => name.toLowerCase() === 'authorization' && MARK.test(value.trim())
  );

function rawOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  return input instanceof URL ? input.href : input.url;
}

function namesOf(given: HeadersInit | undefined): string[] {
  if (!given || given instanceof Headers) return [];
  return Array.isArray(given) ? given.map((entry) => String(entry[0])) : Object.keys(given);
}

function headOf(request: Request, raw: string, names: readonly string[]): string[] | null {
  const url = new URL(request.url);
  const coded = [url.pathname, ...url.pathname.split('/'), url.search.slice(1), url.hash.slice(1)];
  const decoded: string[] = [];
  for (const text of coded) {
    try {
      decoded.push(decodeURIComponent(text));
    } catch {
      return null;
    }
  }
  return [
    request.method,
    raw,
    request.url,
    ...decoded,
    ...[...url.searchParams].flat(),
    ...names,
    ...[...request.headers].flat(),
  ].filter((text) => text !== '');
}

type Parsed = { raw?: string; body?: unknown };

async function bodyText(request: Request): Promise<string> {
  const { signal } = request;
  const reader = (request.body as ReadableStream<Uint8Array>).getReader();
  const stop = () => void reader.cancel(signal.reason).catch(() => undefined);
  signal.addEventListener('abort', stop, { once: true });
  try {
    const decoder = new TextDecoder();
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return text + decoder.decode();
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

async function parsedBody(request: Request): Promise<Parsed | null> {
  if (BODYLESS.has(request.method) || !request.body) return {};
  const raw = await bodyText(request);
  try {
    return { raw, body: JSON.parse(raw) };
  } catch {
    return null;
  }
}

async function scrubbed(
  request: Request,
  head: readonly string[],
  parsed: Parsed,
  strict: Strict
): Promise<{ body?: string } | Response> {
  const { signal } = request;
  try {
    await until(scrubHold().ready(signal), signal);
    const [shown, values] = await until(
      scrubValues([head, parsed.body], { keys: true, signal }),
      signal
    );
    if (shown.some((text, index) => text !== head[index]))
      return refusedFor(strict, 'EACCES', HEAD_HIT);
    if (strict && JSON.stringify(values) !== JSON.stringify(parsed.body))
      return strictRefused(strict);
    const body = parsed.raw === undefined ? undefined : JSON.stringify(values);
    const sent = body === undefined ? [...head] : [...head, body];
    const left = await until(scrubTexts(sent, { signal }), signal);
    if (head.some((text, index) => text !== left[index]))
      return refusedFor(strict, 'EACCES', HEAD_HIT);
    if (body === undefined) return {};
    if (left[head.length] === body) return { body };
    return strict ? strictRefused(strict) : refused('EINVAL', BODY_HIT);
  } catch (error) {
    if (signal.aborted) throw error;
    if (error instanceof Error && error.message === KEY_COLLISION)
      return refusedFor(strict, 'EINVAL', BODY_HIT);
    return refusedFor(strict, error instanceof VaultRefusal ? error.code : undefined, UNSCRUBBABLE);
  }
}

async function kept(response: Response, strict: Strict = null): Promise<Response> {
  if (!moved(response)) return response;
  await response.body?.cancel().catch(() => undefined);
  return refusedFor(strict, 'EACCES', REDIRECTED);
}

async function keylessSend(
  request: Request,
  head: readonly string[] | null,
  send: Send,
  strict: Strict
): Promise<Response> {
  if (!head) return refusedFor(strict, 'EINVAL', UNDECODABLE);
  if ([...request.headers].some(([, value]) => /[\u0080-\uffff]/.test(value)))
    return refusedFor(strict, 'EINVAL', WIDE);
  const parsed = await parsedBody(request);
  if (!parsed) return refusedFor(strict, 'EINVAL', NOT_JSON);
  const done = await scrubbed(request, head, parsed, strict);
  if (done instanceof Response) return done;
  request.signal.throwIfAborted();
  const body = done.body === undefined ? {} : { body: new TextEncoder().encode(done.body) };
  const redirect = strict ? 'manual' : 'error';
  return kept(await send(new Request(request, { redirect, ...body }), strict), strict);
}

export function keylessFetch(given?: Fetch): Fetch {
  return async (raw, options) => {
    const { input, init, strict, forged } = unmarked(raw, options);
    if (forged) return refused('EINVAL', STRICT_FORGED);
    const request = new Request(input, init);
    const head = headOf(request, rawOf(input), namesOf(init?.headers));
    const send: Send = given
      ? checkedSend((ready) => given(ready))
      : (dispatch ?? checkedSend((ready) => globalThis.fetch(ready)));
    return dropped(await keylessSend(request, head, send, strict));
  };
}

export function vaultFetch(
  vault: Port,
  inner: Fetch,
  route: ModelRoute,
  rejecting: (provider: string) => () => void = () => () => undefined,
  keyless: (request: Request) => boolean = () => false
): Fetch {
  const prepared = async (
    request: Request,
    headers: HeaderList,
    provider: string | null,
    loose: boolean,
    strict: Strict
  ) => {
    const target: RefreshTarget | undefined = provider === null ? undefined : { provider };
    const rejected = provider === null ? undefined : rejecting(provider);
    const response = await through(
      {
        prepare: async (outgoing) => {
          const { request: ready, hits } = await vault.model(provider ?? undefined, outgoing);
          if (!strict) return ready;
          if (hits?.length !== 0) {
            strictSeen(strict, 'refused');
            throw new StrictRefusal();
          }
          strictSeen(strict, 'checked');
          return ready;
        },
        ...(target ? { refresh: () => vault.refresh(target) } : {}),
        strict,
      },
      inner,
      request,
      headers,
      loose
    );
    if (response.status === 401) rejected?.();
    return response;
  };
  dispatch = (request, strict) => {
    const headers: HeaderList = [...request.headers];
    const provider = carriesKey(headers) ? undefined : route(request);
    if (provider === undefined)
      return checkedSend((ready) => inner(ready, { headers }))(request, strict);
    return prepared(request, headers, provider, false, strict);
  };
  const sent = async ({ input, init, strict }: Marked): Promise<Response> => {
    const request = new Request(input, init);
    const headers = headerList(request, input, init);
    if (carriesKey(headers))
      return strict ? strictRefused(strict, UNSCRUBBED) : refused('EACCES', UNSCRUBBED);
    const provider = route(request);
    const loose = keyless(request);
    if (provider !== undefined)
      return loose
        ? kept(await prepared(request, headers, provider, true, strict))
        : prepared(request, headers, provider, false, strict);
    if (!loose)
      return strict ? strictRefused(strict, STRICT_UNROUTED) : inner(request, { headers });
    const head = headOf(request, rawOf(input), namesOf(init?.headers));
    return keylessSend(
      request,
      head,
      checkedSend((ready) => inner(ready)),
      strict
    );
  };
  return async (input, init) => {
    const marked = unmarked(input, init);
    if (marked.forged) return refused('EINVAL', STRICT_FORGED);
    return dropped(await sent(marked));
  };
}

export function mcpFetch(vault: Port, inner: Fetch, server: string): Fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    return through(
      {
        prepare: (outgoing) => vault.mcp(server, outgoing),
        refresh: () => vault.refresh({ server }),
      },
      inner,
      request,
      headerList(request, input, init)
    );
  };
}

export const NO_VAULT_SIGN_IN = "MCP sign-in needs seven's vault: update seven";

function oauthOf(url: string, params: URLSearchParams): OAuthConfig {
  const scope = params.get('scope');
  const resource = params.get('resource');
  return {
    tokenUrl: url,
    clientId: params.get('client_id') ?? '',
    ...(scope ? { scope } : {}),
    ...(resource ? { resource } : {}),
  };
}

export function grantFetch(vault: Port, server: string, base: Fetch): Fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const params =
      request.method === 'POST' ? new URLSearchParams(await request.clone().text()) : undefined;
    if (params?.get('grant_type') !== 'authorization_code') return base(request);
    if (absent(vault)) throw new Error(NO_VAULT_SIGN_IN);
    const response = await base(new Request(request, { redirect: 'manual' }));
    if (!response.ok) return response;
    const raw = new Uint8Array(await response.arrayBuffer());
    try {
      const granted = await vault.grant(server, raw, oauthOf(request.url, params));
      return new Response(granted.response as BodyInit, {
        status: response.status,
        headers: { 'content-type': 'application/json' },
      });
    } catch (error) {
      throw new Error(
        `the vault didn't keep the sign-in: ${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      raw.fill(0);
    }
  };
}
