import type { State } from '../state.ts';
import { scrubHold, scrubText } from './scrub.ts';
import type { VaultState } from './vault.ts';

export const STALE = 'This view has changed. Select the item again.';

export async function displayError(error: unknown): Promise<Error> {
  const message = await scrubText(error instanceof Error ? error.message : String(error)).catch(
    () => 'This action could not be completed.'
  );
  return new Error(message);
}

export type Floor = State<Pick<VaultState, 'version' | 'needed'>>;

export class Projection<T, V> {
  #revision = 0;
  #input?: T;
  #active?: AbortController;
  #waiting?: Promise<void>;
  #closed = false;
  readonly #off: () => void;
  readonly #render: (raw: T, signal: AbortSignal) => Promise<V>;
  readonly #publish: (shown: V | null) => void;

  constructor(
    floor: Floor | undefined,
    render: (raw: T, signal: AbortSignal) => Promise<V>,
    publish: (shown: V | null) => void
  ) {
    this.#render = render;
    this.#publish = publish;
    let stamp = '';
    this.#off =
      floor?.subscribe(({ version, needed }) => {
        const next = `${version}:${needed}`;
        if (next === stamp) return;
        stamp = next;
        this.#revision++;
        this.#publish(null);
        this.#start();
      }) ?? (() => undefined);
  }

  set(input: T): void {
    if (this.#input === input) return;
    this.#input = input;
    this.#revision++;
    this.#start();
  }

  #start(): void {
    if (this.#closed || this.#waiting || this.#input === undefined) return;
    this.#active = new AbortController();
    this.#waiting = this.#drain(this.#active.signal);
  }

  async #drain(signal: AbortSignal): Promise<void> {
    try {
      for (;;) {
        const revision = this.#revision;
        try {
          await scrubHold().ready(signal);
          if (revision !== this.#revision) continue;
          const shown = await this.#render(this.#input as T, signal);
          if (!signal.aborted && revision === this.#revision) this.#publish(shown);
        } catch {
          if (!signal.aborted && revision === this.#revision) this.#publish(null);
        }
        if (signal.aborted || revision === this.#revision) break;
      }
    } finally {
      this.#waiting = undefined;
    }
  }

  async settled(): Promise<void> {
    while (this.#waiting !== undefined) await this.#waiting;
  }

  close(): void {
    this.#closed = true;
    this.#active?.abort();
    this.#off();
  }
}
