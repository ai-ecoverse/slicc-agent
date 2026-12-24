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
  readonly preview?: (agentId: string, path: string, copy?: string) => Promise<FolderPreview>;
  readonly add?: (seat: string, folder: { preview: string; secrets?: string[] }) => Promise<void>;
  readonly takeBack?: (id: string) => Promise<void>;
  readonly update?: (id: string, folder: { preview: string; secrets?: string[] }) => Promise<void>;
  #opened = false;

  constructor(folders: OfferedGuestFolders) {
    super();
    this.#folders = folders;
    const { offered, preview, previewUpdate, add, takeBack, update } = folders;
    if (offered) this.offered = (agentId) => offered(agentId, BACKGROUND_CONTEXT);
    if (preview)
      this.preview = (agentId, path, copy) =>
        copy !== undefined && previewUpdate
          ? previewUpdate(copy, BACKGROUND_CONTEXT)
          : preview(agentId, path, BACKGROUND_CONTEXT);
    if (add) this.add = (seat, folder) => add(seat, folder, BACKGROUND_CONTEXT);
    if (takeBack) this.takeBack = (id) => takeBack(id, BACKGROUND_CONTEXT);
    if (update) this.update = (id, folder) => update(id, folder, BACKGROUND_CONTEXT);
    folders.guestFolders.subscribe(({ folders: next }) => this.emit('folders', next));
    folders.sharing?.subscribe(() => this.emit('folders', folders.guestFolders.value.folders));
  }

  shares(): boolean {
    return this.#folders.sharing?.value.shares === true;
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
