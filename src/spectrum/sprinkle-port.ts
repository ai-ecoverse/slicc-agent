import type { Sprinkle, SprinkleEvents, SprinklePort } from '@ai-ecoverse/slicc-spectrum/ui';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type { AgentConnection } from '../client.ts';
import { attempt, type Report, warn } from './attempt.ts';
import { Emitter } from './emitter.ts';

type Payload = { action?: unknown; data?: unknown; target?: unknown } | null;
type Sent = { action: string; data: JsonValue | null; target: string | null };

export interface DipRef {
  agentId: string;
  messageId: string;
  index: number;
}

function dipId(ref: DipRef): string {
  return `dip:${ref.agentId}/${ref.messageId}/${ref.index}`;
}

function payloadOf(payload: unknown, targeted: boolean): Sent {
  const value = (payload ?? null) as Payload;
  return {
    action: String(value?.action ?? ''),
    data: (value?.data ?? null) as JsonValue | null,
    target: targeted && typeof value?.target === 'string' ? value.target : null,
  };
}

export class SprinkleAdapter extends Emitter<SprinkleEvents> implements SprinklePort {
  readonly #connection: AgentConnection;
  readonly #report: Report;
  readonly #tab: string | null;

  constructor(connection: AgentConnection, report: Report = warn, tab: string | null = null) {
    super();
    this.#connection = connection;
    this.#report = report;
    this.#tab = tab;
    connection.sprinkles?.subscribe(() => this.emit('sprinkles', this.list()));
  }

  list(): readonly Sprinkle[] {
    return this.#connection.sprinkles?.value ?? [];
  }

  send(id: string, payload: unknown): void {
    this.#send(id, payloadOf(payload, true), 'send sprinkle actions');
  }

  call(id: string, method: string, args: readonly unknown[]): Promise<unknown> {
    const given = method === 'cgi' ? [{ ...(args[0] as object), tab: this.#tab }] : args;
    return this.#connection.control.sprinkleCall(
      id,
      method,
      given as JsonValue[],
      BACKGROUND_CONTEXT
    );
  }

  dip(ref: DipRef, payload: unknown): void {
    this.#send(dipId(ref), payloadOf(payload, false), 'send dip actions');
  }

  dipCall(ref: DipRef, method: string, args: readonly unknown[]): Promise<unknown> {
    return this.#connection.control.sprinkleCall(
      dipId(ref),
      method,
      args as JsonValue[],
      BACKGROUND_CONTEXT
    );
  }

  #send(id: string, payload: Sent, what: string): void {
    attempt(
      this.#connection.control.sprinkleSend(id, payload, BACKGROUND_CONTEXT),
      what,
      this.#report
    );
  }
}
