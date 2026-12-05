import type { Context } from '@earendil-works/chord/context';
import { awaitWithContext, BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { displayError, type Floor, Projection, STALE } from '../secrets/projection.ts';
import { scrubTexts } from '../secrets/scrub.ts';
import { createState } from '../state.ts';
import type { MemoryEntry, MemoryScope } from './format.ts';
import type { MemoryDraft } from './runtime.ts';
import type { MemoryFiles, Place } from './store.ts';

export type Listed = Place & { group?: 'cones' | 'roles'; name: string };
export type ScopeFile = { place: Listed; text: string | null };
export type Contents = { files: ScopeFile[]; entries: MemoryEntry[] };

type FileRevision = { file: ScopeFile; ids: Map<string, string> };
type Scope = { revision: FileRevision; shown: MemoryScope };
type Row = { original: MemoryEntry; shown: MemoryEntry };
type Page = { scopes: Scope[]; rows: Row[] };

function handle(ids: Map<string, string>, key: string): string {
  const prior = ids.get(key);
  if (prior) return prior;
  const id = crypto.randomUUID();
  ids.set(key, id);
  return id;
}

const fields = (row: MemoryEntry) => [row.section, row.title, row.body];

function revise(file: ScopeFile, prior?: FileRevision): FileRevision {
  return prior && prior.file.place.file === file.place.file && prior.file.text === file.text
    ? prior
    : { file, ids: new Map() };
}

function entry(
  row: MemoryEntry,
  id: string,
  scope: string,
  texts: string[],
  i: number
): MemoryEntry {
  return {
    ...row,
    id,
    scope,
    section: texts[i] as string,
    title: texts[i + 1] as string,
    body: texts[i + 2] as string,
  };
}

export class MemoryPanel {
  readonly memories = createState<MemoryEntry[]>([]);
  readonly scopes = createState<MemoryScope[]>([]);
  readonly #projection: Projection<Contents, Page>;
  readonly #files: MemoryFiles;
  readonly #scopeIds = new Map<string, string>();
  #revisions = new Map<string, FileRevision>();
  #contents: Contents = { files: [], entries: [] };
  #page: Page | null = null;

  constructor(files: MemoryFiles, floor?: Floor) {
    this.#files = files;
    this.#projection = new Projection(
      floor,
      (raw, signal) => this.#render(raw, signal),
      (next) => {
        this.#page = next;
        this.scopes.replace(BACKGROUND_CONTEXT, next?.scopes.map(({ shown }) => shown) ?? []);
        this.memories.replace(BACKGROUND_CONTEXT, next?.rows.map(({ shown }) => shown) ?? []);
      }
    );
  }

  async #render(contents: Contents, signal: AbortSignal): Promise<Page> {
    const revisions = this.#revisions;
    const names = contents.files.flatMap(({ place }) => [place.scope, place.name]);
    const texts = await scrubTexts([...names, ...contents.entries.flatMap(fields)], { signal });
    const scopes = contents.files.map(({ place }, i) => ({
      revision: revisions.get(place.scope) as FileRevision,
      shown: {
        id: handle(this.#scopeIds, place.scope),
        name: texts[i * 2] as string,
        label: texts[i * 2 + 1] as string,
        ...(place.group ? { group: place.group } : {}),
      },
    }));
    const rows = contents.entries.map((original, i) => {
      const revision = revisions.get(original.scope) as FileRevision;
      return {
        original,
        shown: entry(
          original,
          handle(revision.ids, original.id),
          this.#scopeIds.get(original.scope) as string,
          texts,
          names.length + i * 3
        ),
      };
    });
    return { scopes, rows };
  }

  get contents(): Contents {
    return this.#contents;
  }

  load(next: Contents): void {
    if (JSON.stringify(next) === JSON.stringify(this.#contents) && this.#page) return;
    const previous = this.#revisions;
    const originals = new Map(this.#contents.entries.map((row) => [row.id, row]));
    this.#revisions = new Map(
      next.files.map((file) => [file.place.scope, revise(file, previous.get(file.place.scope))])
    );
    for (const row of next.entries) {
      const revision = this.#revisions.get(row.scope) as FileRevision;
      const prior = previous.get(row.scope);
      if (!prior || prior === revision || prior.file.place.file !== revision.file.place.file)
        continue;
      const original = originals.get(row.id);
      const id = prior.ids.get(row.id);
      if (
        id &&
        original?.section === row.section &&
        original.title === row.title &&
        original.body === row.body &&
        original.tag === row.tag
      )
        revision.ids.set(row.id, id);
    }
    this.#contents = next;
    this.#projection.set(next);
  }

  #current(scope: Scope): boolean {
    return (
      this.#revisions.get(scope.revision.file.place.scope) === scope.revision &&
      !!this.#page?.scopes.some((item) => item.revision === scope.revision)
    );
  }

  async save(
    draft: MemoryDraft,
    reload: () => Promise<void>,
    context: Context
  ): Promise<MemoryEntry> {
    const scope = this.#page?.scopes.find(({ shown }) => shown.id === draft.scope);
    const row = this.#page?.rows.find(({ shown }) => shown.id === draft.id);
    if (
      !scope ||
      !this.#current(scope) ||
      (draft.id !== undefined && row?.shown.scope !== draft.scope)
    )
      throw new Error(STALE);
    const { file } = scope.revision;
    try {
      const written = await this.#files.change(
        file.place,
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
        { panel: { before: file.text, current: () => this.#current(scope) } }
      );
      const original = written.entry as MemoryEntry;
      await awaitWithContext(
        reload().catch(() => undefined),
        context
      );
      await awaitWithContext(this.#projection.settled(), context);
      const current = this.#revisions.get(original.scope);
      if (current && current.file.text === written.snapshot) {
        const saved = this.#page?.rows.find(
          (item) => item.shown.id === current.ids.get(original.id)
        );
        if (saved) return saved.shown;
      }
      const texts = await scrubTexts(fields(original), { signal: context.abortSignal }).catch(
        () => ['', '', '']
      );
      context.abortSignal?.throwIfAborted();
      return entry(original, crypto.randomUUID(), scope.shown.id, texts, 0);
    } catch (error) {
      context.abortSignal?.throwIfAborted();
      throw await displayError(error);
    }
  }

  async remove(id: string, reload: () => Promise<void>, context: Context): Promise<boolean> {
    const row = this.#page?.rows.find(({ shown }) => shown.id === id);
    const scope = this.#page?.scopes.find(({ shown }) => shown.id === row?.shown.scope);
    if (!row || !scope || !this.#current(scope)) throw new Error(STALE);
    const { file } = scope.revision;
    try {
      const written = await this.#files.change(
        file.place,
        { kind: 'remove', id: row.original.id },
        context,
        { panel: { before: file.text, current: () => this.#current(scope) } }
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
