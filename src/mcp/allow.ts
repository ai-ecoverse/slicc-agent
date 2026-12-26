import type { CodemodeTool } from '@earendil-works/pi-codemode';
import { defineDoc } from '@earendil-works/pi-durable';
import { boundedDeltas } from '../checkpoints.ts';
import { mcpNamespace, nameMatcher } from './config.ts';

export const MCP_SECTION = 'mcp_servers';

export const RESOURCE_NAMES: ReadonlySet<string> = new Set([
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
]);

export const McpAllowDoc = defineDoc<{ allow: string[] | null }>({
  kind: 'slicc.mcp',
  checkpointWhen: boundedDeltas,
  version: 1,
  scope: 'conversation',
  history: 'rewindable',
  fork: 'asOf',
  initial: () => ({ allow: null }),
});

export interface CodemodeExtra {
  tools: CodemodeTool[];
  globals: CodemodeTool[];
}

export function mcpEntries(names: readonly string[] | undefined): string[] | null {
  if (!names) return null;
  return names.filter((name) => name.startsWith('mcp__') || RESOURCE_NAMES.has(name));
}

export const EXCLUDED = '-';

function split(allow: readonly string[]): { kept: string[]; dropped: string[] } {
  const kept = allow.filter((entry) => !entry.startsWith(EXCLUDED));
  const dropped = allow
    .filter((entry) => entry.startsWith(EXCLUDED))
    .map((entry) => entry.slice(EXCLUDED.length));
  return { kept, dropped };
}

export function allows(allow: readonly string[] | null, name: string): boolean {
  if (allow === null) return true;
  const { kept, dropped } = split(allow);
  return nameMatcher(kept)(name) && !nameMatcher(dropped)(name);
}

export function serverAllowed(allow: readonly string[] | null, server: string): boolean {
  if (allow === null) return true;
  const prefix = `${mcpNamespace(server)}__`;
  return split(allow).kept.some((entry) => {
    if (entry.startsWith(prefix)) return true;
    if (!entry.includes('*')) return false;
    return prefix.startsWith(entry.slice(0, entry.indexOf('*')));
  });
}
