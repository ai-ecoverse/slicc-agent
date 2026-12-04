import type { Context } from '@earendil-works/chord/context';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { displayError, type Floor, Projection, STALE } from '../secrets/projection.ts';
import { scrubTexts } from '../secrets/scrub.ts';
import { createState } from '../state.ts';
import type { MemoryEntry, MemoryScope } from './format.ts';
import type { MemoryDraft } from './runtime.ts';
import type { MemoryFiles, Place } from './store.ts';

export type Listed = Place & { group?: 'cones' | 'roles'; name: string };
export type ScopeFile = { place: Listed; text: string | null };
export type Contents = { files: ScopeFile[]; entries: MemoryEntry[] };

type Row = { original: MemoryEntry; shown: MemoryEntry };
type Scope = { file: ScopeFile; shown: MemoryScope };
type Page = { contents: Contents; rows: Row[]; scopes: Scope[] };

async function page(contents: Contents, signal: AbortSignal): Promise<Page> {
  const names = contents.files.flatMap(({ place }) => [place.scope, place.name]);
  const fields = contents.entries.flatMap(({ section, title, body }) => [section, title, body]);
  const shown = await scrubTexts([...names, ...fields], { signal });
  const scopes = contents.files.map((file, i) => ({
    file,
    shown: {
      id: crypto.randomUUID(),
      name: shown[i * 2] as string,
      label: shown[i * 2 + 1] as string,
      ...(file.place.group ? { group: file.place.group } : {}),
    },
  }));
  const ids = new Map(scopes.map(({ file, shown }) => [file.place.scope, shown.id]));
  const rows = contents.entries.map((original, i) => {
    const at = names.length + i * 3;
    return {
      original,
      shown: {
        ...original,
        id: crypto.randomUUID(),
        scope: ids.get(original.scope) as string,
        section: shown[at] as string,
        title: shown[at + 1] as string,
        body: shown[at + 2] as string,
      },
    };
  });
  return { contents, scopes, rows };
}

export class MemoryPanel {
  readonly memories = createState<MemoryEntry[]>([]);
  readonly scopes = createState<MemoryScope[]>([]);
  readonly #projection: Projection<Contents, Page>;
  readonly #files: MemoryFiles;
  #contents: Contents = { files: [], entries: [] };
  #page: Page | null = null;

  constructor(files: MemoryFiles, floor?: Floor) {
    this.#files = files;
    this.#projection = new Projection(floor, page, (next) => {
      this.#page = next;
      this.scopes.replace(BACKGROUND_CONTEXT, next?.scopes.map(({ shown }) => shown) ?? []);
      this.memories.replace(BACKGROUND_CONTEXT, next?.rows.map(({ shown }) => shown) ?? []);
    });
  }

  get contents(): Contents {
    return this.#contents;
  }

  load(next: Contents): void {
    if (JSON.stringify(next) === JSON.stringify(this.#contents) && this.#page) return;
    this.#contents = next;
    this.#projection.set(next);
  }

  #current(view: Page | null): view is Page {
    return !!view && view === this.#page && view.contents === this.#contents;
  }

  async save(
    draft: MemoryDraft,
    reload: () => Promise<void>,
    context: Context
  ): Promise<MemoryEntry> {
    const view = this.#page;
    if (!this.#current(view)) throw new Error(STALE);
    const scope = view.scopes.find(({ shown }) => shown.id === draft.scope);
    const row = view.rows.find(({ shown }) => shown.id === draft.id);
    if (!scope || (draft.id !== undefined && (!row || row.shown.scope !== draft.scope)))
      throw new Error(STALE);
    try {
      const written = await this.#files.change(
        scope.file.place,
        {
          kind: 'save',
          section: draft.section,
          title: draft.title,
          body: draft.body,
          tag: draft.tag,
          origin: 'owner',
          ...(row ? { id: row.original.id } : {}),
        },
        context,
        { panel: { before: scope.file.text, current: () => this.#current(view) } }
      );
      await reload();
      await this.#projection.settled();
      const next = this.#page;
      if (
        !this.#current(next) ||
        !next.scopes.some(
          ({ file }) => file.place.file === scope.file.place.file && file.text === written.snapshot
        )
      )
        throw new Error(STALE);
      const saved = next.rows.find(
        ({ original }) =>
          original.id === written.entry?.id &&
          original.section === written.entry.section &&
          original.title === written.entry.title &&
          original.body === written.entry.body &&
          original.tag === written.entry.tag
      );
      if (!saved) throw new Error(STALE);
      return saved.shown;
    } catch (error) {
      throw await displayError(error);
    }
  }

  async remove(id: string, reload: () => Promise<void>, context: Context): Promise<boolean> {
    const view = this.#page;
    if (!this.#current(view)) throw new Error(STALE);
    const row = view.rows.find(({ shown }) => shown.id === id);
    const scope = view.scopes.find(({ shown }) => shown.id === row?.shown.scope);
    if (!row || !scope) throw new Error(STALE);
    try {
      const written = await this.#files.change(
        scope.file.place,
        { kind: 'remove', id: row.original.id },
        context,
        { panel: { before: scope.file.text, current: () => this.#current(view) } }
      );
      await reload();
      return written.found;
    } catch (error) {
      throw await displayError(error);
    }
  }

  close(): void {
    this.#projection.close();
  }
}
