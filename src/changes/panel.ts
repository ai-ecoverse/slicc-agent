import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { textHash } from '../memory/origin.ts';
import { type Floor, Projection, STALE } from '../secrets/projection.ts';
import { scrubValues } from '../secrets/scrub.ts';
import { createState } from '../state.ts';
import { type ChangesView, displayName, type FileChange } from './git.ts';

export type Working = FileChange & { revision: string | null };
type Scan = { unavailable: string | null; changes: Working[] };
type Display = Pick<FileChange, 'path' | 'repo' | 'before' | 'after'>;
type Row = { raw: Working; shown: Display; path: string; handle: string; binding: string };

const keyOf = ({ repo, path }: FileChange) => JSON.stringify([repo, path]);

export class ChangePanel {
  readonly view = createState<ChangesView>({ unavailable: null, changes: [] });
  readonly #projection: Projection<Scan, { rows: Row[]; view: ChangesView }>;
  readonly #salt = crypto.randomUUID();
  readonly #cache = new Map<string, Row>();
  readonly #actions = new Map<string, Working>();
  readonly #bindings = new Map<string, { base: string; path: string; binding: string }>();
  #signature = '';

  constructor(floor?: Floor) {
    this.#projection = new Projection(
      floor,
      (scan, signal) => this.#render(scan, signal),
      (page) => {
        this.#cache.clear();
        this.#actions.clear();
        if (!page) this.#signature = '';
        if (page) this.#bindings.clear();
        for (const row of page?.rows ?? []) {
          const key = keyOf(row.raw);
          this.#bindings.set(key, { base: row.shown.path, path: row.path, binding: row.binding });
          this.#cache.set(key, row);
          this.#actions.set(row.handle, row.raw);
        }
        this.view.replace(BACKGROUND_CONTEXT, page?.view ?? { unavailable: null, changes: [] });
      }
    );
  }

  async #render(scan: Scan, signal: AbortSignal) {
    const cachedRows = new Map(this.#cache);
    const pending = new Map<string, Display>();
    for (const raw of scan.changes) {
      const key = keyOf(raw);
      if (!cachedRows.has(key)) {
        const { path, repo, before, after } = raw;
        pending.set(key, { path, repo, before, after });
      }
    }
    const { unavailable, changes } = await scrubValues(
      { unavailable: scan.unavailable, changes: [...pending.values()] },
      { signal }
    );
    const fresh = new Map([...pending.keys()].map((key, i) => [key, changes[i] as Display]));
    const displays = scan.changes.map(
      (raw) => (cachedRows.get(keyOf(raw))?.shown ?? fresh.get(keyOf(raw))) as Display
    );
    const bases = new Set(displays.map(({ path }) => path));
    const names = new Map<string, string>();
    for (const [i, raw] of scan.changes.entries()) {
      const key = keyOf(raw);
      const prior = this.#bindings.get(key);
      if (prior && prior.base === displays[i]?.path) names.set(prior.path, key);
    }
    const rows = await Promise.all(
      scan.changes.map(async (raw, i) => {
        const key = keyOf(raw);
        const cached = cachedRows.get(key);
        if (cached) return cached;
        const shown = displays[i] as Display;
        const prior = this.#bindings.get(key);
        const path =
          prior?.base === shown.path ? prior.path : displayName(shown.path, key, names, bases);
        return {
          raw,
          shown,
          path,
          handle: crypto.randomUUID(),
          binding: prior?.binding ?? (await textHash(this.#salt + key)),
        };
      })
    );
    const view = rows.map(({ raw, shown, path, handle, binding }) => ({
      ...shown,
      path,
      handle,
      binding,
      status: raw.status,
      kind: raw.kind,
    }));
    return { rows, view: { unavailable, changes: view } };
  }

  load(scan: Scan): void {
    const revisions = new Map(scan.changes.map((raw) => [keyOf(raw), raw.revision]));
    const signature = JSON.stringify([scan.unavailable, [...revisions].sort()]);
    if (this.#signature === signature && !scan.changes.some((row) => row.revision === null)) return;
    this.#signature = signature;
    for (const [key, row] of this.#cache) {
      if (row.raw.revision !== null && row.raw.revision === revisions.get(key)) continue;
      this.#cache.delete(key);
      this.#actions.delete(row.handle);
    }
    for (const key of this.#bindings.keys()) if (!revisions.has(key)) this.#bindings.delete(key);
    this.#projection.set(scan);
  }

  resolve(handle: string): Working {
    const raw = this.#actions.get(handle);
    if (!raw?.revision) throw new Error(STALE);
    return raw;
  }

  close(): void {
    this.#projection.close();
  }
}
