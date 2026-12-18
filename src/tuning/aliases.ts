import { type ToolRegistration, type Wrap, wrapTool } from '@earendil-works/pi-durable';

type Args = Record<string, unknown>;
type Aliases = Readonly<Record<string, string>>;
type Schema = { properties?: Record<string, { type?: unknown }>; required?: readonly string[] };

const PATH: Aliases = {
  file_path: 'path',
  filePath: 'path',
  filename: 'path',
  file: 'path',
  absolute_path: 'path',
};

const REPLACE: Aliases = {
  old_string: 'oldText',
  new_string: 'newText',
  oldString: 'oldText',
  newString: 'newText',
  old_str: 'oldText',
  new_str: 'newText',
  old_text: 'oldText',
  new_text: 'newText',
};

export const ALIASES: Readonly<Record<string, Aliases>> = {
  bash: {
    cmd: 'command',
    script: 'command',
    timeout_seconds: 'timeout',
    timeoutSeconds: 'timeout',
    timeout_sec: 'timeout',
    timeout_s: 'timeout',
  },
  read: { ...PATH, start_line: 'offset', max_lines: 'limit' },
  edit: { ...PATH, ...REPLACE },
  write: { ...PATH, contents: 'content', file_text: 'content', text: 'content' },
};

function plain(value: unknown): value is Args {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function aliased(value: unknown, aliases: Aliases): unknown {
  if (!plain(value)) return value;
  const out: Args = { ...value };
  for (const [from, to] of Object.entries(aliases)) {
    if (!Object.hasOwn(out, from)) continue;
    if (!Object.hasOwn(out, to)) out[to] = out[from];
    delete out[from];
  }
  return out;
}

function typeOf(property: { type?: unknown } | undefined): string {
  const type = property?.type;
  return typeof type === 'string' ? type : 'any';
}

export function expected(name: string, schema: object): string {
  const { properties = {}, required = [] } = schema as Schema;
  const listed = Object.entries(properties).map(
    ([key, property]) =>
      `${key} (${typeOf(property)}, ${required.includes(key) ? 'required' : 'optional'})`
  );
  return `${name} takes: ${listed.join(', ')}.`;
}

export type Checked = { readonly diagnostics?: readonly { code?: string; message: string }[] };

export function explained<R extends Checked>(result: R, name: string, schema: object): R {
  const diagnostics = result.diagnostics ?? [];
  if (!diagnostics.some((diagnostic) => diagnostic.code === 'invalid_arguments')) return result;
  return {
    ...result,
    diagnostics: diagnostics.map((diagnostic) =>
      diagnostic.code === 'invalid_arguments'
        ? { ...diagnostic, message: `${diagnostic.message}\n${expected(name, schema)}` }
        : diagnostic
    ),
  };
}

function edits(value: unknown): unknown {
  if (!plain(value)) return value;
  if (plain(value.edits)) return { ...value, edits: aliased(value.edits, REPLACE) };
  if (!Array.isArray(value.edits)) return value;
  return { ...value, edits: value.edits.map((edit) => aliased(edit, REPLACE)) };
}

export function argumentAliases(tool: ToolRegistration): Wrap {
  const aliases = ALIASES[tool.name] ?? {};
  const fix = tool.name === 'edit' ? edits : (value: unknown) => value;
  return wrapTool(tool, (inner) => ({
    ...inner,
    prepareArguments(args: unknown) {
      const renamed = fix(aliased(args, aliases));
      const prepared = inner.prepareArguments ? inner.prepareArguments(renamed) : renamed;
      return fix(prepared) as never;
    },
  }));
}
