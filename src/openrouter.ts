import type { OAuthAuth, OAuthCredential, Provider } from '@earendil-works/pi-ai';
import { CALLBACK_CHANNEL, mcpRedirect } from './oauth/callback.ts';
import { pkce, randomState } from './oauth/pkce.ts';

export const OPENROUTER = 'openrouter';
export const OPENROUTER_AUTHORIZE = 'https://openrouter.ai/auth';
export const OPENROUTER_KEYS = 'https://openrouter.ai/api/v1/auth/keys';
export const OPENROUTER_LOGIN_MS = 5 * 60 * 1000;
export const OPENROUTER_LABEL = 'SLICC';
const EXCHANGE_MS = 30_000;

export interface CallbackChannel {
  onmessage: ((event: { data: unknown }) => void) | null;
  close(): void;
}

export interface OpenRouterSignIn {
  redirect?: () => string;
  fetch?: typeof fetch;
  listen?: (name: string) => CallbackChannel;
  timeoutMs?: number;
}

interface Answer {
  state?: unknown;
  code?: unknown;
  error?: unknown;
  error_description?: unknown;
}

const broadcast = (name: string) => new BroadcastChannel(name) as unknown as CallbackChannel;

const here = () => mcpRedirect(globalThis.location);

function answered(channel: CallbackChannel, state: string, signal: AbortSignal): Promise<Answer> {
  return new Promise<Answer>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    channel.onmessage = ({ data }) => {
      const answer = data as Answer | null;
      if (answer?.state !== state) return;
      signal.removeEventListener('abort', stop);
      resolve(answer);
    };
  });
}

function refusal(answer: Answer): Error {
  const detail = [answer.error_description, answer.error].find(
    (text): text is string => typeof text === 'string' && text.trim() !== ''
  );
  return new Error(`OpenRouter refused the sign-in: ${detail ?? 'no reason given'}`);
}

async function exchange(
  code: string,
  verifier: string,
  send: typeof fetch,
  signal: AbortSignal
): Promise<string> {
  const response = await send(OPENROUTER_KEYS, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: 'S256' }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(EXCHANGE_MS)]),
  });
  const body = (await response.json().catch(() => null)) as { key?: unknown } | null;
  if (response.status === 403) throw new Error('OpenRouter refused the code exchange');
  if (!response.ok || typeof body?.key !== 'string' || !body.key)
    throw new Error(`OpenRouter gave no key (HTTP ${response.status})`);
  return body.key;
}

export function authorizeUrl(callback: string, challenge: string, state: string): string {
  const url = new URL(OPENROUTER_AUTHORIZE);
  url.search = new URLSearchParams({
    callback_url: callback,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
    key_label: OPENROUTER_LABEL,
  }).toString();
  return url.href;
}

export function openrouterOAuth(options: OpenRouterSignIn = {}): OAuthAuth {
  return {
    name: 'OpenRouter sign-in',
    loginLabel: 'Sign in with OpenRouter',
    async login(interaction) {
      const signal = AbortSignal.any([
        interaction.signal,
        AbortSignal.timeout(options.timeoutMs ?? OPENROUTER_LOGIN_MS),
      ]);
      const { verifier, challenge } = await pkce();
      const state = randomState();
      const channel = (options.listen ?? broadcast)(CALLBACK_CHANNEL);
      try {
        const answer = answered(channel, state, signal);
        interaction.notify({
          type: 'auth_url',
          url: authorizeUrl((options.redirect ?? here)(), challenge, state),
        });
        const reply = await answer;
        if (reply.error !== undefined) throw refusal(reply);
        if (typeof reply.code !== 'string' || !reply.code)
          throw new Error('OpenRouter sent no authorization code');
        const send = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
        const key = await exchange(reply.code, verifier, send, signal);
        return {
          type: 'oauth',
          access: key,
          refresh: '',
          expires: Number.POSITIVE_INFINITY,
        } satisfies OAuthCredential;
      } finally {
        channel.close();
      }
    },
    refresh: async (credential) => credential,
    toAuth: async (credential) => ({ apiKey: credential.access }),
  };
}

export function openrouterSignIn(base: Provider, options?: OpenRouterSignIn): Provider {
  return { ...base, auth: { ...base.auth, oauth: openrouterOAuth(options) } };
}
