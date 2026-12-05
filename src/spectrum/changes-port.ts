import type { Change, ChangesPort } from '@ai-ecoverse/slicc-spectrum/ui';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { CLONE_COMMAND, displayName } from '../changes/git.ts';
import type { AgentConnection } from '../client.ts';
import { STALE } from '../secrets/projection.ts';
import { attempt, type Report, warn } from './attempt.ts';
import { Emitter } from './emitter.ts';

export interface ChangesEvents {
  changes: readonly Change[];
}

export class ChangesAdapter extends Emitter<ChangesEvents> implements ChangesPort {
  readonly #connection: AgentConnection;
  readonly #report: Report;
  #opened = false;
  #actions = new Map<string, string>();
  readonly #bindings = new Map<string, string>();

  constructor(connection: AgentConnection, report: Report = warn) {
    super();
    this.#connection = connection;
    this.#report = report;
    connection.changes?.subscribe(() => this.emit('changes', this.#list()));
  }

  #open(): void {
    if (this.#opened) return;
    this.#opened = true;
    void this.#connection.control.changesOpen(BACKGROUND_CONTEXT).catch(() => undefined);
  }

  changes(): readonly Change[] {
    this.#open();
    return this.#list();
  }

  #list(): (Change & { handle: string })[] {
    const changes = this.#connection.changes?.value?.changes ?? [];
    this.#actions.clear();
    const names = new Set(changes.map(({ path }) => path));
    return changes.map(({ path, binding, handle, repo, status, before, after }) => {
      const name = displayName(path, binding, this.#bindings, names);
      this.#actions.set(name, handle ?? '');
      return { path: name, handle, repo, status, before, after, agentId: null };
    });
  }

  unavailable(): string | null {
    this.#open();
    return this.#connection.changes?.value?.unavailable ?? null;
  }

  commands(): readonly string[] {
    return [CLONE_COMMAND];
  }

  accept(path: string, handle?: string): void {
    const target = this.#target(path, handle);
    attempt(
      target !== undefined
        ? this.#connection.control.changeAcceptHandle(target, BACKGROUND_CONTEXT)
        : Promise.reject(new Error(STALE)),
      'accept changes',
      this.#report
    );
  }

  async revert(path: string, handle?: string): Promise<void> {
    const target = this.#target(path, handle);
    if (target === undefined) throw new Error(STALE);
    const result = await this.#connection.control.changeRevertHandle(target, BACKGROUND_CONTEXT);
    if (result.error !== null) throw new Error(result.error);
  }

  #target(path: string, handle: string | undefined): string | undefined {
    if (handle === undefined) return this.#actions.get(path);
    const listed = this.#connection.changes?.value?.changes ?? [];
    return listed.some((row) => row.handle === handle) ? handle : undefined;
  }
}
