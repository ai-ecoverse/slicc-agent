import type { PortEndpoint } from './wire.ts';

const BEAT_MS = 5_000;
const FRESH_MS = 15_000;
const ANSWER_MS = 2_000;

export function beating(port: PortEndpoint, ms = BEAT_MS): () => void {
  const timer = setInterval(() => port.postMessage({}), ms);
  const stop = () => clearInterval(timer);
  port.addEventListener('message', ({ data }) => port.postMessage(data));
  port.addEventListener('close', stop);
  port.start?.();
  port.postMessage({});
  return stop;
}

export type Pulse = ReturnType<typeof pulseOf>;

export function pulseOf(port: PortEndpoint, now: () => number = Date.now) {
  let last: number | undefined;
  let asked = 0;
  let gone = false;
  const waiting = new Map<number, (alive: boolean) => void>();
  const end = () => {
    gone = true;
    for (const answer of waiting.values()) answer(false);
    waiting.clear();
  };
  port.addEventListener('message', ({ data }) => {
    last = now();
    const ask = (data as { ask?: number } | null)?.ask;
    if (ask === undefined) return;
    waiting.get(ask)?.(true);
    waiting.delete(ask);
  });
  port.addEventListener('close', end);
  port.start?.();
  return {
    fresh: () => !gone && last !== undefined && now() - last < FRESH_MS,
    answers(ms = ANSWER_MS): Promise<boolean> {
      if (gone) return Promise.resolve(false);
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
    },
    close() {
      end();
      port.close?.();
    },
  };
}
