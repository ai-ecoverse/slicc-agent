import { type ToolRegistration, type Wrap, wrapTool } from '@earendil-works/pi-durable';

export const DESCRIPTIONS: Readonly<Record<string, string>> = {
  bash: 'Run a bash command in the working directory and return its stdout and stderr. Output over 2000 lines or 50KB keeps its start and end, and the full output is saved to a file. timeout is in seconds, none by default.',
  read: 'Read a text file (2000 lines or 50KB per call; offset and limit for more) or an image (jpg, png, gif, webp), which comes with its path.',
  edit: 'Edit one file by exact text replacement. Each edits[].oldText must match once in the original file and not overlap another; merge nearby changes into one edit, and put all changes to a file in one call. The result shows the changed lines.',
};

export function described(tool: ToolRegistration): Wrap[] {
  const description = DESCRIPTIONS[tool.name];
  return description ? [wrapTool(tool, (inner) => ({ ...inner, description }))] : [];
}
