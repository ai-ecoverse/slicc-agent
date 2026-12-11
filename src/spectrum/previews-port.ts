import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { AgentConnection } from '../client.ts';
import type { LinkPreview } from '../previews/index.ts';

export class PreviewsAdapter {
  readonly #connection: AgentConnection;

  constructor(connection: AgentConnection) {
    this.#connection = connection;
  }

  preview(url: string): Promise<LinkPreview | null> {
    return this.#connection.control.preview(url, BACKGROUND_CONTEXT).catch(() => null);
  }
}
