import type { Hit } from '@ai-ecoverse/slicc-scrub';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createState, type MutableState } from '../state.ts';
import type { Scrub, Scrubbable, ScrubOptions, ScrubStream } from './scrub.ts';
import type {
  AgentRecord,
  ErrorCode,
  McpServerEntry,
  OAuthConfig,
  OutgoingRequest,
} from './vault-types.ts';
import { vaultHold } from './view.ts';

export type ScrubPair = { needed: boolean; version: number; ready?: boolean };
export type Prepared = { request: OutgoingRequest; hits?: Hit[] };
export type Locked = 'no' | 'scrubbing' | 'passkey';

export interface VaultState {
  port: 'none' | 'ready' | 'waiting';
  needed: boolean;
  version: number;
  locked: Locked;
  held: number;
}

export const WAITING_MS = 2000;
export const HTTP_KEYS_FROM = '1.28.2';

const RELEASE = /^(\d+)\.(\d+)\.(\d+)$/;

export function releaseAtLeast(release: string | undefined, wanted: string): boolean {
  const given = RELEASE.exec(release ?? '')
    ?.slice(1)
    .map(Number);
  const from = (RELEASE.exec(wanted) as RegExpExecArray).slice(1).map(Number);
  if (!given) return false;
  const at = given.findIndex((part, index) => part !== from[index]);
  return at < 0 || (given[at] as number) > (from[at] as number);
}

export function keysOverHttp(release: string | undefined): boolean {
  return releaseAtLeast(release, HTTP_KEYS_FROM);
}
export const WAITING = 'waiting for the vault';

type Message = Record<string, unknown> & { v: 1; id: number; op: string };

export class VaultRefusal extends Error {
  readonly code: ErrorCode | undefined;

  constructor(code: ErrorCode | undefined, message: string) {
    super(message);
    this.name = 'VaultRefusal';
    this.code = code;
  }
}

export type RefreshTarget = { server: string } | { provider: string };

export interface Granted {
  response: string | Uint8Array;
  records: { kind: string; name: string; placeholder: string }[];
  expiresAt?: number;
}

export interface EndpointSet {
  mcp: McpServerEntry[];
}

interface Pending {
  message: Message;
  at: number;
  resolve(value: unknown): void;
  reject(error: Error): void;
}

type Answer = Record<string, unknown> & {
  id?: unknown;
  error?: { code?: ErrorCode; message?: string };
  scrub?: unknown;
  locked?: unknown;
  version?: unknown;
};

const LOCKS: readonly unknown[] = ['no', 'scrubbing', 'passkey'];

const EMPTY = new Uint8Array();

function isVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function pairOf(value: unknown): ScrubPair | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const pair = value as Partial<ScrubPair>;
  if (
    typeof pair.needed !== 'boolean' ||
    !isVersion(pair.version) ||
    ('ready' in pair && typeof pair.ready !== 'boolean')
  )
    return undefined;
  return { needed: pair.needed, version: pair.version };
}

type ScrubReceipt = { v: 1; nonce: string; version: number };

function receiptOf(value: unknown): ScrubReceipt | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const receipt = value as Partial<ScrubReceipt>;
  if (
    Object.keys(receipt).length !== 3 ||
    receipt.v !== 1 ||
    typeof receipt.nonce !== 'string' ||
    !/^[0-9a-f]{32}$/.test(receipt.nonce) ||
    !isVersion(receipt.version)
  )
    return undefined;
  return { v: 1, nonce: receipt.nonce, version: receipt.version };
}

export class Vault implements Scrub {
  readonly state: MutableState<VaultState>;
  readonly #pending = new Map<number, Pending>();
  readonly #streams = new Set<string>();
  readonly #waiters = new Set<() => void>();
  readonly #now: () => number;
  #port: MessagePort | undefined;
  #confirmed: number | undefined;
  #since = 0;
  #pair: ScrubPair = { needed: false, version: 0 };
  #locked: Locked = 'no';
  #release: string | undefined;
  #seen = 0;
  #serial = 0;
  #streamSerial = 0;
  readonly #tag = Math.random().toString(36).slice(2, 10);

  constructor(now: () => number = Date.now) {
    this.#now = now;
    this.state = createState<VaultState>(this.#snapshot());
  }

  get needed(): boolean {
    const confirmed = this.#confirmed;
    return confirmed === undefined || this.#pair.needed || this.#seen > confirmed;
  }

  get release(): string | undefined {
    return this.#release;
  }

  get connected(): boolean {
    return this.#port !== undefined;
  }

  connect(port: MessagePort | undefined, scrub: unknown, locked?: unknown): void {
    if (port && port !== this.#port) {
      if (this.#port) this.#port.onmessage = null;
      this.#port = port;
      this.#confirmed = undefined;
      this.#since = this.#now();
      setTimeout(() => this.#refresh(), WAITING_MS);
      port.onmessage = (event) => {
        if (this.#port === port) this.#answer(event.data as Answer);
      };
      port.start?.();
    }
    this.#apply(scrub);
    if (typeof locked === 'boolean') this.#locked = locked ? 'passkey' : 'no';
    this.#refresh();
  }

  ready(signal?: AbortSignal): Promise<void> {
    if (!this.#holding()) return Promise.resolve();
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      const done = () => {
        this.#waiters.delete(done);
        signal?.removeEventListener('abort', stop);
        resolve();
      };
      const stop = () => {
        this.#waiters.delete(done);
        reject(signal?.reason);
      };
      this.#waiters.add(done);
      signal?.addEventListener('abort', stop, { once: true });
    });
  }

  async texts<T extends Scrubbable>(texts: readonly T[], options?: ScrubOptions): Promise<T[]> {
    return (await this.report(texts, options)).texts;
  }

  async report<T extends Scrubbable>(
    texts: readonly T[],
    options?: ScrubOptions
  ): Promise<{ texts: T[]; hits?: Hit[] }> {
    if (!this.needed) return { texts: [...texts], hits: [] };
    const answer = (await this.#call('redact', { texts: [...texts] }, options?.signal)) as {
      texts: T[];
      hits: Hit[];
      version: number;
    };
    return { texts: answer.texts, ...(Array.isArray(answer.hits) ? { hits: answer.hits } : {}) };
  }

  async model(provider: string | undefined, request: OutgoingRequest): Promise<Prepared> {
    const fields = provider === undefined ? { request } : { provider, request };
    const reply = (await this.#call('model', fields)) as {
      request: OutgoingRequest;
      hits?: unknown;
    };
    return { request: reply.request, ...(Array.isArray(reply.hits) ? { hits: reply.hits } : {}) };
  }

  async mcp(server: string, request: OutgoingRequest): Promise<OutgoingRequest> {
    return ((await this.#call('mcp', { server, request })) as { request: OutgoingRequest }).request;
  }

  async records(): Promise<AgentRecord[]> {
    return ((await this.#call('records', {})) as { records: AgentRecord[] }).records;
  }

  async grant(
    server: string,
    response: string | Uint8Array,
    oauth: OAuthConfig,
    name?: string
  ): Promise<Granted> {
    const fields = { server, response, oauth, ...(name === undefined ? {} : { name }) };
    const { response: shown, records, expiresAt } = (await this.#call('grant', fields)) as Granted;
    return { response: shown, records, ...(expiresAt === undefined ? {} : { expiresAt }) };
  }

  async grantProvider(grant: {
    provider: string;
    name: string;
    response: Uint8Array;
    settings?: Record<string, string>;
  }): Promise<Omit<Granted, 'response'>> {
    const { records, expiresAt } = (await this.#call('grant', { ...grant })) as Granted;
    return { records, ...(expiresAt === undefined ? {} : { expiresAt }) };
  }

  async refresh(target: RefreshTarget, name?: string): Promise<string> {
    const fields = { ...target, ...(name === undefined ? {} : { name }) };
    return ((await this.#call('refresh', fields)) as { state: string }).state;
  }

  async endpoints(set: EndpointSet): Promise<void> {
    await this.#call('endpoints', { mcp: set.mcp });
  }

  stream(): ScrubStream {
    let stream: string | undefined;
    return {
      push: (chunk) => {
        if (stream === undefined && !this.needed) return Promise.resolve(chunk);
        if (stream === undefined) {
          stream = `${this.#tag}-${++this.#streamSerial}`;
          this.#streams.add(stream);
          void this.#call('redactStream', { stream });
        }
        return this.#call('push', { stream, chunk }).then(
          (answer) => (answer as { chunk: Uint8Array }).chunk
        );
      },
      end: async () => {
        if (stream === undefined) return EMPTY;
        const { chunk: tail } = (await this.#call('end', { stream })) as { chunk: Uint8Array };
        this.#streams.delete(stream);
        return tail;
      },
      drop: () => {
        if (stream === undefined) return;
        const dropped = stream;
        this.#streams.delete(dropped);
        for (const [id, item] of this.#pending)
          if (item.message.stream === dropped && item.message.op !== 'redactStream') {
            this.#pending.delete(id);
            item.resolve({ chunk: EMPTY });
          }
        void this.#call('drop', { stream: dropped });
      },
    };
  }

  #call(op: string, fields: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const message: Message = { v: 1, id: ++this.#serial, op, ...fields };
    const result = new Promise((resolve, reject) => {
      const drop = () => {
        if (!this.#pending.delete(message.id)) return;
        this.#refresh();
        reject(signal?.reason);
      };
      const off = () => signal?.removeEventListener('abort', drop);
      signal?.addEventListener('abort', drop, { once: true });
      this.#pending.set(message.id, {
        message,
        at: this.#now(),
        resolve: (value) => {
          off();
          resolve(value);
        },
        reject: (error) => {
          off();
          reject(error);
        },
      });
    });
    if (this.#confirmed !== undefined) this.#port?.postMessage(message);
    setTimeout(() => this.#refresh(), WAITING_MS);
    this.#refresh();
    return result;
  }

  #answer(data: Answer): void {
    if (!data || typeof data !== 'object') return;
    if (data.op === 'welcome') this.#welcome(data.status);
    else if (this.#confirmed !== undefined) this.#reply(data);
    this.#refresh();
  }

  #reply(data: Answer): void {
    this.#apply(data.scrub, true);
    if (LOCKS.includes(data.locked)) this.#locked = data.locked as Locked;
    const item = typeof data.id === 'number' ? this.#pending.get(data.id) : undefined;
    if (!item) return;
    this.#pending.delete(data.id as number);
    if (isVersion(data.version)) this.#seen = Math.max(this.#seen, data.version);
    if (data.error)
      item.reject(new VaultRefusal(data.error.code, data.error.message ?? 'the vault refused'));
    else item.resolve(data);
  }

  #welcome(status: unknown): void {
    const given = status as { scrub?: unknown; locked?: unknown; version?: unknown } | null;
    const pair = pairOf(given?.scrub);
    const first = this.#confirmed === undefined;
    if (first && !pair) return;
    this.#release = typeof given?.version === 'string' ? given.version : undefined;
    if (first) this.#confirmed = (pair as ScrubPair).version;
    this.#apply(given?.scrub, true);
    if (typeof given?.locked === 'boolean') this.#locked = given.locked ? 'passkey' : 'no';
    if (first) this.#flush();
  }

  #flush(): void {
    const port = this.#port as MessagePort;
    const queued = [...this.#pending.values()];
    const opening = new Set(
      queued.filter((item) => item.message.op === 'redactStream').map((item) => item.message.stream)
    );
    for (const stream of this.#streams)
      if (!opening.has(stream)) void this.#call('redactStream', { stream });
    for (const item of queued) port.postMessage(item.message);
  }

  #apply(value: unknown, live = false): void {
    const pair = pairOf(value);
    if (!pair) return;
    const newer = pair.version > this.#pair.version;
    this.#pair = {
      needed: pair.needed || (!(live && newer) && this.#pair.needed),
      version: newer ? pair.version : this.#pair.version,
    };
    if (live && this.#confirmed !== undefined)
      this.#confirmed = Math.max(this.#confirmed, pair.version);
  }

  #waiting(): boolean {
    const now = this.#now();
    if (this.#port && this.#confirmed === undefined && now - this.#since >= WAITING_MS) return true;
    return [...this.#pending.values()].some((item) => now - item.at >= WAITING_MS);
  }

  #holding(): boolean {
    return (
      this.needed &&
      (this.#confirmed === undefined || this.#waiting() || this.#locked === 'passkey')
    );
  }

  #snapshot(): VaultState {
    return {
      port: !this.#port ? 'none' : this.#waiting() ? 'waiting' : 'ready',
      needed: this.needed,
      version: this.#pair.version,
      locked: this.#locked,
      held: this.#pending.size,
    };
  }

  #refresh(): void {
    const next = this.#snapshot();
    const before = this.state.value;
    if (Object.entries(next).some(([key, value]) => before[key as keyof VaultState] !== value))
      this.state.replace(BACKGROUND_CONTEXT, next);
    if (this.#holding()) return;
    for (const done of [...this.#waiters]) done();
  }
}

export function holdText(state: VaultState): string | undefined {
  const hold = vaultHold(state);
  if (!hold) return undefined;
  return hold.reason === 'locked' ? 'unlock the vault to continue' : WAITING;
}

export function listenVault(
  scope: { addEventListener(type: 'message', listener: (event: MessageEvent) => void): void },
  vault: Vault
): void {
  scope.addEventListener('message', ({ data, ports }) => {
    const message = data as {
      vault?: MessagePort;
      scrub?: unknown;
      locked?: unknown;
      scrubReceipt?: unknown;
    } | null;
    if (!message || typeof message !== 'object') return;
    if ('scrubReceipt' in message) {
      try {
        const receipt = receiptOf(message.scrubReceipt);
        const pair = pairOf(message.scrub);
        if (
          !receipt ||
          !pair ||
          pair.version !== receipt.version ||
          ports.length !== 1 ||
          Object.keys(message).some((key) => key !== 'scrub' && key !== 'scrubReceipt')
        )
          return;
        vault.connect(undefined, pair);
        ports[0].postMessage(receipt);
      } finally {
        for (const port of ports) port.close();
      }
      return;
    }
    if (!('vault' in message || 'scrub' in message || 'locked' in message)) return;
    vault.connect(message.vault, message.scrub, message.locked);
  });
}
