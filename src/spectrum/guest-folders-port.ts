import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { AgentConnection } from '../client.ts';
import type { GuestFolder, Looked, Outcome } from '../guests/folder-types.ts';
import type { AgentGuestFolders } from '../services.ts';
import { Emitter } from './emitter.ts';

export interface GuestFoldersEvents {
  folders: readonly GuestFolder[];
}

export class GuestFoldersAdapter extends Emitter<GuestFoldersEvents> {
  readonly #folders: AgentGuestFolders;
  #opened = false;

  constructor(folders: AgentGuestFolders) {
    super();
    this.#folders = folders;
    folders.guestFolders.subscribe(({ folders: next }) => this.emit('folders', next));
  }

  list(): readonly GuestFolder[] {
    if (!this.#opened) {
      this.#opened = true;
      void this.#folders.open(BACKGROUND_CONTEXT).catch(() => {
        this.#opened = false;
      });
    }
    return this.#folders.guestFolders.value.folders;
  }

  place(id: string, into: string): Promise<void> {
    return this.#folders.place(id, into, BACKGROUND_CONTEXT);
  }

  look(id: string, path: string): Promise<Looked> {
    return this.#folders.look(id, path, BACKGROUND_CONTEXT);
  }

  accept(id: string, items: { path: string; handle: string }[]): Promise<Outcome> {
    return this.#folders.accept(id, items, BACKGROUND_CONTEXT);
  }

  discard(id: string, items: { path: string; version: string }[]): Promise<Outcome> {
    return this.#folders.discard(id, items, BACKGROUND_CONTEXT);
  }
}

export const guestFoldersOf = ({
  guestFolders,
}: Pick<AgentConnection, 'guestFolders'>): { guestFolders?: GuestFoldersAdapter } =>
  guestFolders ? { guestFolders: new GuestFoldersAdapter(guestFolders) } : {};
