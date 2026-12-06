import {
  type Collect,
  type Exact,
  type ScrubOptions,
  scrubBatch,
  scrubBatchExact,
} from '../secrets/scrub.ts';

const SAFE = /^[\w@%+=:,./-]+$/;

export const shellWord = (word: string): string =>
  SAFE.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`;

const text = (value: unknown): value is string => typeof value === 'string';

export function rootOnlyOf(value: unknown): Record<string, boolean> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const kept = Object.entries(value).filter(
    (entry): entry is [string, boolean] => typeof entry[1] === 'boolean'
  );
  return Object.fromEntries(kept);
}

export type Words = { path?: unknown; argv: readonly unknown[]; target?: unknown; cwd?: unknown };

export function commandOf(request: Words): string {
  return [request.path || request.argv[0], ...request.argv.slice(1)]
    .map((word) => shellWord(String(word)))
    .join(' ');
}

type Shown = Words & { rootOnly?: unknown };

export function shownWords<T extends Shown>(request: T, options?: ScrubOptions): Promise<T> {
  return scrubBatch((collect) => wordReader(collect, request), options);
}

export function shownWordsExact<T extends Shown>(
  request: T,
  options?: ScrubOptions
): Promise<Exact<T>> {
  return scrubBatchExact((collect) => wordReader(collect, request), options);
}

export function wordReader<T extends Shown>(collect: Collect, request: T): () => T {
  const facts = rootOnlyOf(request.rootOnly);
  const paths = Object.keys(facts ?? {});
  const named = [request.path, request.target, request.cwd].map((value) =>
    text(value) ? value : ''
  );
  const argv = request.argv.map((word) => String(word));
  const read = collect([...named, ...argv, ...paths]);
  return () => {
    const shown = read();
    const [path, target, cwd] = shown as [string, string, string];
    const words = shown.slice(3, 3 + argv.length);
    const merged = new Map<string, boolean>();
    paths.forEach((key, at) => {
      const seen = shown[3 + argv.length + at] as string;
      merged.set(
        seen,
        (merged.get(seen) ?? true) && (facts as Record<string, boolean>)[key] === true
      );
    });
    return {
      ...request,
      argv: words,
      ...(text(request.path) ? { path } : {}),
      ...(text(request.target) ? { target } : {}),
      ...(text(request.cwd) ? { cwd } : {}),
      ...(facts ? { rootOnly: Object.fromEntries(merged) } : {}),
    };
  };
}
