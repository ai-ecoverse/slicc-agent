import type {
  GuestDraft,
  GuestEvents,
  GuestGate,
  GuestPort,
  GuestSeat,
} from '@ai-ecoverse/slicc-spectrum/ui';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { AgentConnection } from '../client.ts';
import { DEFAULT_GUEST_POLICY, type GateKind } from '../guests/policy.ts';
import type { WorkOffer } from '../guests/seats.ts';
import { Emitter } from './emitter.ts';

export interface GuestHub {
  mint(request: GuestDraft & { agentId: string }): Promise<{ id: string; url: string }>;
  revoke(id: string): Promise<void>;
}

export const NO_HUB = 'Inviting guests needs the tray hub.';
export const NOT_OWNER_DEVICE = "Only the owner's devices can invite guests.";
export const NO_CONTROL = NOT_OWNER_DEVICE;
export const NO_OWNER = NOT_OWNER_DEVICE;

const offered = (kinds: readonly GateKind[]): GuestGate[] =>
  kinds.map((kind) => (kind === 'scoop' ? 'scoop:*' : kind));

export class GuestAdapter extends Emitter<GuestEvents> implements GuestPort {
  readonly #connection: AgentConnection;
  readonly #hub: GuestHub | null;
  readonly work?: () => WorkOffer;
  readonly setWork?: (id: string, work: 'free' | 'asks') => Promise<void>;

  constructor(connection: AgentConnection, hub: GuestHub | null) {
    super();
    this.#connection = connection;
    this.#hub = hub;
    connection.guests?.subscribe(() => this.emit('seats', this.list()));
    const { guestOffer: offer, control } = connection;
    offer?.subscribe(() => this.emit('seats', this.list()));
    if (connection.viewOnly || !connection.guestWork) return;
    if (offer) this.work = () => offer.value;
    this.setWork = async (id, work) => {
      const { error } = await control.guestWork(id, work, BACKGROUND_CONTEXT);
      if (error) throw new Error(error);
    };
  }

  list(): readonly GuestSeat[] {
    return this.#connection.guests?.value ?? [];
  }

  gates(): ReturnType<NonNullable<GuestPort['gates']>> {
    const policy = this.#connection.approvalPolicy?.value?.guests ?? DEFAULT_GUEST_POLICY;
    return {
      messages: offered(policy.allowedMessageGates),
      tools: offered(policy.allowedToolGates),
    };
  }

  fromInvite(): boolean {
    return this.#connection.settings?.state.value?.guestsFromInvite === true;
  }

  unavailable(): string | null {
    const connection = this.#connection;
    if (connection.guest || !connection.guests) return NOT_OWNER_DEVICE;
    return this.#hub ? null : NO_HUB;
  }

  async mint(
    agentId: string,
    draft: GuestDraft & { work?: 'free' }
  ): Promise<{ seat: GuestSeat; url: string }> {
    const problem = this.unavailable();
    if (problem) throw new Error(problem);
    const hub = this.#hub as GuestHub;
    const gates = { messages: draft.gates.messages, tools: draft.gates.tools };
    const minted = await hub.mint({
      label: draft.label,
      expiresAt: draft.expiresAt,
      gates,
      agentId,
    });
    const opened = await this.#connection.control
      .guestOpen(
        {
          id: minted.id,
          label: draft.label,
          agentId,
          expiresAt: draft.expiresAt,
          gates,
          ...(draft.work === 'free' && this.work ? { work: draft.work } : {}),
        },
        BACKGROUND_CONTEXT
      )
      .catch((error: Error) => ({ seat: null, error: error.message }));
    if (!opened.seat) {
      await hub.revoke(minted.id).catch(() => undefined);
      throw new Error(opened.error);
    }
    return { seat: opened.seat, url: minted.url };
  }

  async revoke(id: string): Promise<void> {
    await this.#connection.control.guestRevoke(id, BACKGROUND_CONTEXT);
    await this.#hub?.revoke(id);
  }
}
