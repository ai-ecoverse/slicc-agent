import type { Memory, MemoryDraft, MemoryEvents, MemoryPort } from '@ai-ecoverse/slicc-spectrum/ui';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { AgentConnection } from '../client.ts';
import type { MemoryScope } from '../memory/format.ts';
import { attempt, type Report, warn } from './attempt.ts';
import { Emitter } from './emitter.ts';

export class MemoryAdapter extends Emitter<MemoryEvents> implements MemoryPort {
  readonly #connection: AgentConnection;
  readonly #report: Report;

  constructor(connection: AgentConnection, report: Report = warn) {
    super();
    this.#connection = connection;
    this.#report = report;
    connection.memories?.subscribe(() => this.emit('memories', this.list()));
    connection.memoryScopes?.subscribe(() => this.emit('memories', this.list()));
  }

  list(): readonly Memory[] {
    const scopes = new Set(this.scopes().map((scope) => scope.id));
    return (this.#connection.memories?.value ?? []).filter((row) => scopes.has(row.scope));
  }

  scopes(): readonly MemoryScope[] {
    return this.#connection.memoryScopes?.value ?? [];
  }

  save(draft: MemoryDraft): Memory {
    const previous = this.list().find((row) => row.id === draft.id);
    const scope = this.scopes().find((row) =>
      draft.scope === 'global' ? row.name === 'global' && !row.group : row.id === draft.scope
    );
    attempt(
      scope
        ? this.#connection.control.memorySave(
            { ...draft, id: draft.id ?? null, scope: scope.id },
            BACKGROUND_CONTEXT
          )
        : Promise.reject(new Error('Select a current memory scope first.')),
      'save memories',
      this.#report
    );
    return (
      previous ?? { id: '', scope: '', section: '', title: '', body: '', tag: null, updatedAt: 0 }
    );
  }

  remove(id: string): void {
    attempt(
      this.#connection.control.memoryRemove(id, BACKGROUND_CONTEXT),
      'remove memories',
      this.#report
    );
  }
}
