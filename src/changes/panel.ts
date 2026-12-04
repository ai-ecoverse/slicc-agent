import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { type Floor, Projection, STALE } from '../secrets/projection.ts';
import { scrubValues } from '../secrets/scrub.ts';
import { createState } from '../state.ts';
import type { ChangesView, FileChange } from './git.ts';

export type Working = FileChange & { revision: string | null };
type Scan = { unavailable: string | null; changes: Working[] };
type Row = { raw: Working; base: string; path: string; handle: string };

export class ChangePanel {
  readonly view = createState<ChangesView>({ unavailable: null, changes: [] });
  readonly #projection: Projection<Scan, { rows: Row[]; view: ChangesView }>;
  #rows: Row[] = [];
  readonly #valid = new Set<string>();
  readonly #owners = new Map<string, string>();

  constructor(floor?: Floor) {
    this.#projection = new Projection(
      floor,
      (scan, signal) => this.#render(scan, signal),
      (page) => {
        this.#rows = page?.rows ?? [];
        this.#valid.clear();
        for (const { raw, path, handle } of this.#rows) {
          this.#owners.set(path, JSON.stringify([raw.repo, raw.path]));
          this.#valid.add(handle);
        }
        this.view.replace(BACKGROUND_CONTEXT, page?.view ?? { unavailable: null, changes: [] });
      }
    );
  }

  async #render(scan: Scan, signal: AbortSignal) {
    const { unavailable, changes } = await scrubValues(
      {
        unavailable: scan.unavailable,
        changes: scan.changes.map(({ path, repo, before, after }) => ({
          path,
          repo,
          before,
          after,
        })),
      },
      { signal }
    );
    const old = changes.map(({ path }, i) => {
      const raw = scan.changes[i] as Working;
      return this.#rows.find(
        (row) => row.raw.path === raw.path && row.raw.repo === raw.repo && row.base === path
      );
    });
    const names = new Set(old.map((row) => row?.path));
    const bases = new Set(changes.map(({ path }) => path));
    const rows = changes.map(({ path: base }, i) => {
      const raw = scan.changes[i] as Working;
      const previous = old[i];
      let path = previous?.path ?? base;
      const owner = JSON.stringify([raw.repo, raw.path]);
      const taken = (name: string) =>
        names.has(name) || (this.#owners.has(name) && this.#owners.get(name) !== owner);
      if (!previous && taken(path)) {
        let n = 2;
        do path = `${base} (${n++})`;
        while (taken(path) || bases.has(path));
      }
      names.add(path);
      const handle =
        previous && this.#valid.has(previous.handle) ? previous.handle : crypto.randomUUID();
      return { base, path, raw, handle };
    });
    const view = rows.map(({ raw, handle, path }, i) => ({
      ...(changes[i] as Pick<FileChange, 'before' | 'after' | 'repo'>),
      path,
      handle,
      kind: raw.kind,
      status: raw.status,
    }));
    return { rows, view: { unavailable, changes: view } };
  }

  load(scan: Scan): void {
    for (const row of this.#rows) {
      if (
        !scan.changes.some(
          (item) =>
            item.path === row.raw.path &&
            item.repo === row.raw.repo &&
            item.revision === row.raw.revision
        )
      )
        this.#valid.delete(row.handle);
    }
    this.#projection.set(scan);
  }

  resolve(handle: string): Working {
    const row = this.#rows.find((item) => item.handle === handle);
    if (!row?.raw.revision || !this.#valid.has(handle)) throw new Error(STALE);
    return row.raw;
  }

  close(): void {
    this.#projection.close();
  }
}
