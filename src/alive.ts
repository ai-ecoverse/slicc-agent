import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createState, type State } from './state.ts';
import type { PortEndpoint } from './wire.ts';

const BEAT_MS = 5_000;
const FRESH_MS = 15_000;
const ANSWER_MS = 2_000;

export interface WorkerState {
  readonly gone: boolean;
}

const nameOf = (id: string): string => `slicc-agent-worker:${id}`;

const startedHere = new Set<string>();
const owned = new WeakMap<object, State<WorkerState>>();

export const isStartedHere = (id: string): boolean => startedHere.has(id);

export const own = (port: PortEndpoint, worker: State<WorkerState>): void => {
  owned.set(port, worker);
};

export const workerOf = (port: PortEndpoint): State<WorkerState> | undefined => owned.get(port);

export function telling(id: string) {
  startedHere.add(id);
  const channel = new BroadcastChannel(nameOf(id));
  return {
    tell: (gone: boolean) => channel.postMessage({ gone }),
    close: () => channel.close(),
  };
}

export function hearing(id: string): { worker: State<WorkerState>; close(): void } {
  const worker = createState<WorkerState>({ gone: false });
  const channel = new BroadcastChannel(nameOf(id));
  channel.addEventListener('message', ({ data }) =>
    worker.replace(BACKGROUND_CONTEXT, { gone: data?.gone === true })
  );
  return { worker, close: () => channel.close() };
}

export function holding(
  port: PortEndpoint,
  id: string,
  locks: LockManager = navigator.locks
): Promise<void> {
  let held = false;
  return locks
    .request(nameOf(id), () => {
      held = true;
      port.postMessage({ held });
      return new Promise<void>(() => undefined);
    })
    .catch(() => (held ? holding(port, id, locks) : undefined));
}

export function beating(port: PortEndpoint, ms = BEAT_MS): () => void {
  const timer = setInterval(() => port.postMessage({}), ms);
  const stop = () => clearInterval(timer);
  port.addEventListener('message', ({ data }) => port.postMessage(data));
  port.addEventListener('close', stop);
  port.start?.();
  port.postMessage({});
  return stop;
}

export interface Watch {
  id: string;
  told: (gone: boolean) => void;
  locks?: LockManager | undefined;
}

export type Pulse = ReturnType<typeof pulseOf>;

export function pulseOf(port: PortEndpoint, watch?: Watch, now: () => number = Date.now) {
  let last: number | undefined;
  let asked = 0;
  let ended = false;
  let freed: number | undefined;
  let gone = false;
  let request: AbortController | undefined;
  const waiting = new Map<number, (alive: boolean) => void>();
  const end = () => {
    ended = true;
    request?.abort();
    for (const answer of waiting.values()) answer(false);
    waiting.clear();
  };
  const tell = (next: boolean) => {
    if (gone === next || ended) return;
    gone = next;
    watch?.told(next);
  };
  const answers = (ms = ANSWER_MS): Promise<boolean> => {
    if (ended) return Promise.resolve(false);
    const ask = ++asked;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        waiting.delete(ask);
        resolve(false);
      }, ms);
      waiting.set(ask, (alive) => {
        clearTimeout(timer);
        resolve(alive);
      });
      port.postMessage({ ask });
    });
  };
  const free = async () => {
    freed = asked;
    if (!(await answers()) && freed !== undefined) tell(true);
  };
  const waitFor = ({ id, locks = navigator.locks }: Watch) => {
    request?.abort();
    request = new AbortController();
    locks.request(nameOf(id), { signal: request.signal }, () => void free()).catch(() => undefined);
  };
  port.addEventListener('message', ({ data }) => {
    last = now();
    const { ask, held } = (data ?? {}) as { ask?: number; held?: boolean };
    if (held && watch && !ended) waitFor(watch);
    if (ask === undefined) return;
    if (freed !== undefined && ask > freed) {
      freed = undefined;
      tell(false);
    }
    waiting.get(ask)?.(true);
    waiting.delete(ask);
  });
  port.addEventListener('close', end);
  port.start?.();
  return {
    fresh: () => !ended && freed === undefined && last !== undefined && now() - last < FRESH_MS,
    answers,
    close() {
      end();
      port.close?.();
    },
  };
}
