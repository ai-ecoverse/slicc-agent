import {
  type CodemodeTool,
  renderToolSample,
  toCodemodeIdentifier,
} from '@earendil-works/pi-codemode';

export interface Namespace {
  name: string;
  description?: string;
  instructions?: string;
}

function isNamespaceName(namespace: string, query: string): boolean {
  const id = toCodemodeIdentifier(namespace);
  const queryId = toCodemodeIdentifier(query);
  const suffix = (name: string) => name.slice(name.lastIndexOf('__') + 2);
  return (
    namespace === query || id === queryId || suffix(namespace) === query || suffix(id) === queryId
  );
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1);
}

export function rank(
  query: string,
  documents: readonly { name: string; text: string }[],
  limit: number
): string[] {
  const terms = words(query);
  if (!terms.length) return [];
  const tokenized = documents.map((doc) => ({ name: doc.name, words: words(doc.text) }));
  const frequency = new Map<string, number>();
  for (const doc of tokenized)
    for (const term of new Set(doc.words)) frequency.set(term, (frequency.get(term) ?? 0) + 1);
  const total = tokenized.length;
  const scored = tokenized.map((doc) => {
    let score = 0;
    for (const term of terms) {
      const count = doc.words.filter((word) => word === term || word.startsWith(term)).length;
      if (!count) continue;
      const df = frequency.get(term) ?? 0;
      const idf = Math.log(1 + (total - df + 0.5) / (df + 0.5));
      score += idf * ((count * 2.2) / (count + 1.2 * (0.25 + (0.75 * doc.words.length) / 20)));
    }
    return { name: doc.name, score };
  });
  return scored
    .filter((doc) => doc.score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map((doc) => doc.name);
}

export const DEFAULT_SEARCH_LIMIT = 8;

export function discoveryGlobals(
  tools: readonly CodemodeTool[],
  namespaceOf: (tool: string) => Namespace | undefined
): CodemodeTool[] {
  const samples = new Map(tools.map((tool) => [tool.name, renderToolSample(tool)]));
  const entry = (name: string) => ({
    name: toCodemodeIdentifier(name),
    description: samples.get(name) as string,
  });
  return [
    {
      name: 'searchTools',
      spread: true,
      execute: (args) => {
        const [query, options] = args as [
          unknown,
          { limit?: unknown; namespace?: unknown } | undefined,
        ];
        if (typeof query !== 'string') throw new Error('searchTools() expects a query string');
        const limit = options?.limit ?? DEFAULT_SEARCH_LIMIT;
        if (typeof limit !== 'number' || !Number.isInteger(limit) || limit <= 0)
          throw new Error('searchTools() limit must be a positive integer');
        const namespace = options?.namespace;
        if (namespace !== undefined && namespace !== null && typeof namespace !== 'string')
          throw new Error('searchTools() namespace must be a string');
        const documents = tools.flatMap((tool) => {
          const space = namespaceOf(tool.name);
          if (namespace && (!space || !isNamespaceName(space.name, namespace))) return [];
          return [
            {
              name: tool.name,
              text: [
                tool.name.replace(/_/g, ' '),
                tool.description as string,
                space?.description ?? '',
              ].join(' '),
            },
          ];
        });
        return rank(query, documents, limit).map(entry);
      },
    },
    {
      name: 'describeTool',
      spread: true,
      execute: (args) => {
        const [name] = args as unknown[];
        if (typeof name !== 'string') throw new Error('describeTool() expects a tool name');
        const tool = tools.find(
          (candidate) => candidate.name === name || toCodemodeIdentifier(candidate.name) === name
        );
        return tool ? samples.get(tool.name) : undefined;
      },
    },
    {
      name: 'describeNamespace',
      spread: true,
      execute: (args) => {
        const [name] = args as unknown[];
        if (typeof name !== 'string')
          throw new Error('describeNamespace() expects a namespace name');
        let found: Namespace | undefined;
        const names: string[] = [];
        for (const tool of tools) {
          const space = namespaceOf(tool.name);
          if (!space || !isNamespaceName(space.name, name)) continue;
          found ??= space;
          names.push(toCodemodeIdentifier(tool.name));
        }
        if (!found) return undefined;
        return {
          name: found.name,
          ...(found.description ? { description: found.description } : {}),
          ...(found.instructions ? { instructions: found.instructions } : {}),
          tools: names,
        };
      },
    },
  ];
}
