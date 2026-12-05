export function displayCache<T, V>(
  show: (rows: readonly T[], signal: AbortSignal) => Promise<readonly V[]>
) {
  let cache = new Map<string, V>();
  return {
    clear() {
      cache = new Map();
    },
    async read(rows: readonly T[], signal: AbortSignal): Promise<V[]> {
      const before = cache;
      const keys = rows.map((row) => JSON.stringify(row));
      const missing = new Map<string, T>();
      const next = new Map<string, V>();
      rows.forEach((row, i) => {
        const key = keys[i] as string;
        if (before.has(key)) next.set(key, before.get(key) as V);
        else missing.set(key, row);
      });
      if (missing.size) {
        const values = await show([...missing.values()], signal);
        [...missing.keys()].forEach((key, i) => {
          next.set(key, values[i] as V);
        });
      }
      if (cache === before) cache = next;
      return keys.map((key) => next.get(key) as V);
    },
  };
}
