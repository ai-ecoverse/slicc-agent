export const CALLBACK_CHANNEL = 'slicc-mcp-oauth';
export const CALLBACK_NAME_KEY = 'slicc-mcp-oauth:';
export const CALLBACK_WINDOW_KEY = 'slicc-sign-in-state';
export const MCP_CALLBACK = 'oauth/mcp-callback';
const PACKAGE_ROOT = 'opt/agent/node_modules/';

export function mcpRedirect({ origin, href = origin }: { origin: string; href?: string }): string {
  const root = href.indexOf(PACKAGE_ROOT);
  return new URL(MCP_CALLBACK, root < 0 ? origin : href.slice(0, root)).href;
}
