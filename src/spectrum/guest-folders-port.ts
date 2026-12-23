import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { AgentConnection } from '../client.ts';
import type { FolderPreview, GuestFolder, Looked, Outcome } from '../guests/folder-types.ts';
import type { OfferedGuestFolders } from '../services.ts';
import { Emitter } from './emitter.ts';

export interface GuestFoldersEvents {
  folders: readonly GuestFolder[];
}

export class GuestFoldersAdapter extends Emitter<GuestFoldersEvents> {
  readonly #folders: OfferedGuestFolders;
  readonly offered?: (agentId: string) => Promise<readonly string[]>;
  readonly preview?: (agentId: string, path: string) => Promise<FolderPreview>;
  readonly add?: (seat: string, folder: { preview: string; secrets?: string[] }) => Promise<void>;
  readonly takeBack?: (id: string) => Promise<void>;
  #opened = false;

  constructor(folders: OfferedGuestFolders) {
    super();
    this.#folders = folders;
    const { offered, preview, add, takeBack } = folders;
    if (offered) this.offered = (agentId) => offered(agentId, BACKGROUND_CONTEXT);
    if (preview) this.preview = (agentId, path) => preview(agentId, path, BACKGROUND_CONTEXT);
    if (add) this.add = (seat, folder) => add(seat, folder, BACKGROUND_CONTEXT);
    if (takeBack) this.takeBack = (id) => takeBack(id, BACKGROUND_CONTEXT);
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
