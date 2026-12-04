import { FACADE_PORT, kernelHost, ownKernelServer } from './kernel/loopback.ts';

export interface TransportResponse {
  url?: string;
  redirected?: boolean;
  redirects?: readonly unknown[];
  opaqueRedirect?: boolean;
  status: number;
  statusText?: string;
  headers: HeadersInit;
  body: AsyncIterable<Uint8Array>;
}

export interface Transport {
  traits?: {
    crossOrigin?: 'cors' | 'any';
    manualRedirects?: boolean;
    redirectHops?: boolean;
    redirectPolicy?: boolean;
    unavailable?: boolean;
    exit?: TransportExit;
  };
  fetch(request: {
    url: string;
    method: string;
    headers: [string, string][];
    body?: Uint8Array;
    signal?: AbortSignal;
    redirect?: RequestRedirect;
  }): Promise<TransportResponse>;
}

export interface TransportExit {
  kind: string;
  caps: string[];
}

export function linkedExit(transport: Transport | undefined): TransportExit | undefined {
  const exit = transport?.traits?.exit;
  return typeof exit?.kind === 'string' ? exit : undefined;
}

export function pageOnly(transport: Transport | undefined): boolean {
  return transport?.traits?.crossOrigin === 'cors' && !linkedExit(transport);
}

export interface Reach {
  free(): boolean;
  onChange(listener: () => void): () => void;
}

export function transportReach(client: {
  transport: Transport;
  onTraits?: (listener: () => void) => () => void;
}): Reach {
  return {
    free: () => !client.transport.traits?.unavailable && !pageOnly(client.transport),
    onChange: (listener) => client.onTraits?.(() => listener()) ?? (() => undefined),
  };
}

export type Loopback = (
  request: Request,
  options: { port: number; signal?: AbortSignal }
) => Promise<Response>;

const empty = new Set([101, 103, 204, 205, 304]);
const redirects = new Set([301, 302, 303, 307, 308]);
const bare = (url: string) => url.split('#')[0];

export function kernelPort(url: string): number | undefined {
  const host = new URL(url).hostname.replace(/\.+$/, '');
  if (!kernelHost(host)) return undefined;
  if (!ownKernelServer(host))
    throw new TypeError(
      `${host} isn't a kernel server SLICC may reach: use <port>.kernel.localhost with a port from 1 to 65535 other than ${FACADE_PORT}, the CDP facade`
    );
  return Number(host.split('.')[0]);
}

function stream(body: AsyncIterable<Uint8Array>): ReadableStream<Uint8Array> {
  const iterator = body[Symbol.asyncIterator]();
  return new ReadableStream({
    async pull(controller) {
      const next = await iterator.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel() {
      await iterator.return?.();
    },
  });
}

const UNPROVEN =
  "this route can't show it won't follow a redirect, so a request that holds a credential isn't sent";
const UNSENT =
  "this route can't show it won't follow a redirect, so a request that refuses redirects isn't sent";

function honorsManual(traits: Transport['traits']): boolean {
  if (traits?.unavailable) return false;
  if (traits?.redirectPolicy === true) return true;
  const hops = traits?.redirectHops;
  return traits?.manualRedirects === true && (hops === undefined || hops === false);
}

export function showsRedirects(transport: Transport): boolean {
  return honorsManual(transport.traits) && transport.traits?.crossOrigin !== 'cors';
}

function refused(): Response {
  return new Response(UNPROVEN, {
    status: 403,
    headers: { 'content-type': 'text/plain; charset=utf-8' },
  });
}

function opaque(): Response {
  const response = new Response(null, { status: 502 });
  Object.defineProperty(response, 'type', { value: 'opaqueredirect' });
  return response;
}

function followedBy(response: TransportResponse, url: string): boolean {
  return (
    !!response.redirected ||
    !!response.redirects?.length ||
    (!!response.url && bare(response.url) !== bare(url))
  );
}

async function dropped(response: TransportResponse): Promise<void> {
  await stream(response.body)
    .cancel()
    .catch(() => undefined);
}

const TELEMETRY = 'x-stainless-';

export type HeaderList = [string, string][];

export function headerList(
  request: Request,
  input: RequestInfo | URL,
  init?: RequestInit
): HeaderList {
  const headers = new Headers(request.headers);
  const given = init?.headers ?? (input instanceof Request ? input.headers : undefined);
  for (const [name, value] of new Headers(given)) headers.set(name, value);
  return [...headers];
}

function untracked(headers: HeaderList): HeaderList {
  return headers.filter(([name]) => !name.startsWith(TELEMETRY));
}

async function carried(
  transport: Transport,
  request: Request,
  headers: HeaderList
): Promise<Response> {
  const manual = request.redirect === 'manual';
  const error = request.redirect === 'error';
  const honored = honorsManual(transport.traits);
  if (manual && !honored) return refused();
  if (error && !honored) throw new TypeError(UNSENT);
  const told = manual || (error && transport.traits?.redirectPolicy === true);
  const body = ['GET', 'HEAD'].includes(request.method)
    ? undefined
    : new Uint8Array(await request.arrayBuffer());
  request.signal.throwIfAborted();
  const response = await transport.fetch({
    url: request.url,
    method: request.method,
    headers,
    ...(body ? { body } : {}),
    signal: request.signal,
    ...(told ? { redirect: request.redirect } : {}),
  });
  const followed = followedBy(response, request.url);
  const redirected = followed || redirects.has(response.status) || !!response.opaqueRedirect;
  if ((error && redirected) || (manual && followed)) {
    await dropped(response);
    throw new TypeError('unexpected redirect');
  }
  if (response.opaqueRedirect) {
    await dropped(response);
    return opaque();
  }
  const answer = new Response(empty.has(response.status) ? null : stream(response.body), {
    status: response.status,
    statusText: response.statusText ?? '',
    headers: response.headers,
  });
  if (followed && response.url)
    Object.defineProperties(answer, {
      url: { value: response.url },
      redirected: { value: true },
    });
  return answer;
}

export function latched(signal: AbortSignal): AbortSignal {
  return new Proxy(signal, {
    get(target, key) {
      if (key === 'addEventListener')
        return (type: string, listener: EventListener, options?: AddEventListenerOptions) => {
          if (type === 'abort' && target.aborted) listener.call(target, new Event('abort'));
          else target.addEventListener(type, listener, options);
        };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

async function unredirected(request: Request, response: Response): Promise<Response> {
  if (request.redirect !== 'error' || !redirects.has(response.status)) return response;
  await response.body?.cancel().catch(() => undefined);
  throw new TypeError('unexpected redirect');
}

export function transportFetch(
  transport: Transport,
  origin: string,
  native: typeof fetch = globalThis.fetch.bind(globalThis),
  loopback?: Loopback
): typeof fetch {
  return async (input, init) => {
    const given = new Request(input, init);
    const headers = untracked(headerList(given, input, init));
    const request = new Request(given, { headers });
    const port = kernelPort(request.url);
    if (loopback && port)
      return unredirected(
        request,
        await loopback(request, { port, signal: latched(request.signal) })
      );
    if (
      request.redirect !== 'manual' &&
      (new URL(request.url).origin === origin ||
        transport.traits?.unavailable ||
        request.credentials === 'include')
    ) {
      return native(
        request.credentials === 'include' ? request : new Request(request, { credentials: 'omit' })
      );
    }
    return carried(transport, request, headers);
  };
}
