import {
  type Command,
  forEachChild,
  parse,
  type Redirection,
  type SyntaxNode,
  type Word,
} from 'unbash';
import { allows, EXCLUDED, mcpEntries } from '../mcp/allow.ts';
import { resolved, within } from './paths.ts';

export type Allow = { tools: string[]; commands: string[] };

export type Place = { root: string; home: string };

export type Judged = { as: 'cone' | 'dream'; names: string[] } | { refused: string };

export const DREAM_TOOLS = ['read', 'write', 'edit', 'bash'];

export const READS = [
  'cat',
  'ls',
  'grep',
  'rg',
  'find',
  'head',
  'tail',
  'wc',
  'stat',
  'du',
  'diff',
  'cut',
  'tr',
  'basename',
  'dirname',
  'realpath',
  'pwd',
  'echo',
  'printf',
  'test',
  '[',
  'true',
  'false',
  'date',
  'jq',
  'wiki root',
  'wiki config get',
  'wiki okf list',
  'wiki okf show',
  'wiki okf search',
  'wiki okf backlinks',
  'wiki okf graph',
  'wiki okf validate',
  'wiki okf lint',
  'wiki okf version',
  'wiki okf schema',
];

export const WRITES = ['mkdir', 'mv', 'rm', 'rmdir', 'cp', 'touch', 'wiki log'];

export const NEVER = new Set([
  '.',
  'alias',
  'bash',
  'builtin',
  'busybox',
  'cd',
  'chroot',
  'command',
  'coproc',
  'dash',
  'declare',
  'doas',
  'enable',
  'env',
  'eval',
  'exec',
  'export',
  'fish',
  'flock',
  'hash',
  'ionice',
  'jsh',
  'ksh',
  'local',
  'nice',
  'nohup',
  'parallel',
  'popd',
  'pushd',
  'readonly',
  'script',
  'set',
  'setsid',
  'sh',
  'shopt',
  'source',
  'stdbuf',
  'su',
  'sudo',
  'timeout',
  'trap',
  'typeset',
  'ulimit',
  'umask',
  'unset',
  'unshare',
  'watch',
  'xargs',
  'zsh',
]);

const FIND_ACTIONS = new Set([
  '-delete',
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
  '-fprint',
  '-fprint0',
  '-fprintf',
  '-fls',
]);

const DENIED: Record<string, (arg: string) => boolean> = {
  find: (arg) => FIND_ACTIONS.has(arg),
  rg: (arg) =>
    arg === '--pre' || arg.startsWith('--pre=') || arg === '--search-zip' || /^-[^-]*z/.test(arg),
  wiki: (arg) => arg === '--root' || arg.startsWith('--root='),
};

const NO_PATTERNS = new Set(['find', 'rg']);

const FLAGS: Record<string, { short: string; long: string[] }> = {
  rm: { short: 'rRfdv', long: ['--recursive', '--force', '--dir', '--verbose'] },
  rmdir: { short: 'pv', long: ['--parents', '--verbose'] },
  mkdir: { short: 'pv', long: ['--parents', '--verbose'] },
  mv: { short: 'fnvT', long: ['--force', '--no-clobber', '--verbose'] },
  cp: {
    short: 'rRpafnvT',
    long: ['--recursive', '--archive', '--force', '--no-clobber', '--verbose'],
  },
  touch: { short: 'acm', long: [] },
};

const COMPOUND = new Set([
  'If',
  'For',
  'ArithmeticFor',
  'Select',
  'While',
  'Subshell',
  'BraceGroup',
  'Case',
  'TestCommand',
  'ArithmeticCommand',
  'Redirected',
  'Function',
  'Coproc',
]);

const SUBSTITUTIONS = new Set([
  'CommandExpansion',
  'ProcessSubstitution',
  'ArithmeticCommandExpansion',
]);

const EXPANSIONS = new Set(['SimpleExpansion', 'ParameterExpansion', 'ArithmeticExpansion']);

const PATTERNS = new Set(['Glob', 'ExtendedGlob', 'BraceExpansion']);

const OUTPUTS = new Set(['>', '>>', '>|', '&>', '&>>', '<>']);

const DUPLICATES = new Set(['<&', '>&']);

const NULL = '/dev/null';

function words(entry: string): string[] {
  return entry.split(/\s+/).filter(Boolean);
}

const CODEMODE_TOOL = 'codemode';

const MCP_NAME = /^[A-Za-z0-9_*]+$/;

export function mcpTool(name: string): boolean {
  return (mcpEntries([name]) ?? []).length > 0 && MCP_NAME.test(name);
}

function toolEntry(entry: string): string {
  return DREAM_TOOLS.includes(entry) || entry === CODEMODE_TOOL || mcpTool(entry) ? entry : '';
}

function changed(
  base: readonly string[],
  given: unknown,
  shown: (entry: string) => string,
  excludes: (entry: string) => boolean
) {
  const kept = new Set(base);
  for (const change of Array.isArray(given) ? given : []) {
    if (typeof change !== 'string') continue;
    const removed = change.startsWith(EXCLUDED);
    const entry = shown(removed ? change.slice(EXCLUDED.length) : change);
    if (!entry) continue;
    if (!removed) {
      kept.delete(`${EXCLUDED}${entry}`);
      kept.add(entry);
      continue;
    }
    kept.delete(entry);
    if (excludes(entry)) kept.add(`${EXCLUDED}${entry}`);
  }
  return [...kept];
}

function commandEntry(entry: string): string {
  const named = words(entry);
  return named.length && !NEVER.has(named[0] as string) ? named.join(' ') : '';
}

export function allowOf(changes: { tools?: unknown; commands?: unknown } | undefined): Allow {
  const tools = changed(DREAM_TOOLS, changes?.tools, toolEntry, mcpTool);
  const commands = changed([...READS, ...WRITES], changes?.commands, commandEntry, () => false);
  return { tools, commands };
}

export function mcpAllowOf(allow: Allow): string[] {
  return allow.tools.filter((entry) =>
    mcpTool(entry.startsWith(EXCLUDED) ? entry.slice(EXCLUDED.length) : entry)
  );
}

export function toolAllowed(allow: Allow, name: string): boolean {
  if (mcpTool(name)) return allows(mcpAllowOf(allow), name);
  return allow.tools.includes(name);
}

function scan(node: SyntaxNode): string | null {
  let found: string | null = null;
  const visit = (child: SyntaxNode) => {
    if (found) return;
    if (COMPOUND.has(child.type))
      found = 'only simple commands run in a dream, joined by ;, &&, || or |';
    else if (SUBSTITUTIONS.has(child.type)) found = 'command substitution is refused in a dream';
    else if (EXPANSIONS.has(child.type)) found = 'variables and expansions are refused in a dream';
    else if (child.type === 'Assignment') found = 'variable assignments are refused in a dream';
    else if (child.type === 'Statement' && child.background)
      found = 'background jobs are refused in a dream';
    else forEachChild(child, visit);
  };
  forEachChild(node, visit);
  return found;
}

type Shape = { value: string; pattern: boolean; tilde: boolean };

function shape(word: Word): Shape {
  const parts = word.parts ?? [{ type: 'Literal', text: word.text }];
  const pattern = parts.some((part) => PATTERNS.has(part.type));
  const tilde = parts.some(
    (part, at) =>
      part.type === 'Literal' &&
      (/[=:]~/.test(part.text) || (at === 0 && part.text.startsWith('~')))
  );
  return { value: word.value, pattern, tilde };
}

type Found = { kind: 'read' | 'write' | 'added'; entry: string };

function matched(named: readonly string[], allow: Allow): Found | null {
  let best: string[] | null = null;
  for (const entry of allow.commands) {
    const wanted = words(entry);
    if (wanted.length > named.length || (best && best.length >= wanted.length)) continue;
    if (wanted.every((word, at) => named[at] === word)) best = wanted;
  }
  if (!best) return null;
  const entry = best.join(' ');
  const kind = READS.includes(entry) ? 'read' : WRITES.includes(entry) ? 'write' : 'added';
  return { kind, entry };
}

function outside(shaped: Shape, place: Place): boolean {
  if (shaped.pattern || shaped.tilde) return true;
  const path = resolved(shaped.value, place.root, place.home);
  return path === place.root || !within(path, place.root);
}

function writeArgs(name: string, args: readonly Shape[], place: Place): string | null {
  const flags = FLAGS[name];
  if (!flags) return null;
  let ended = false;
  for (const arg of args) {
    if (!ended && arg.value === '--') {
      ended = true;
      continue;
    }
    const option = !ended && arg.value.startsWith('-') && arg.value !== '-';
    const long = option && arg.value.startsWith('--');
    if (long && !flags.long.includes(arg.value))
      return `${name} ${arg.value} is refused in a dream`;
    if (option && !long && ![...arg.value.slice(1)].every((flag) => flags.short.includes(flag)))
      return `${name} ${arg.value} is refused in a dream`;
    if (!option && outside(arg, place))
      return `${name} writes only inside ${place.root} in a dream, not ${arg.value}`;
  }
  return null;
}

type Checked = { refused: string } | { dream: boolean; name: string };

function redirects(list: readonly Redirection[], place: Place): { refused: string } | boolean {
  let dream = false;
  for (const redirect of list) {
    if (redirect.descriptor?.type === 'FileDescriptorVariable')
      return { refused: 'a redirect to a descriptor variable is refused in a dream' };
    if (redirect.type !== 'Redirect' || !redirect.target) continue;
    const target = shape(redirect.target);
    if (DUPLICATES.has(redirect.operator) && /^(\d+|-)$/.test(target.value)) continue;
    const path = resolved(target.value, place.root, place.home);
    if (path !== NULL && within(path, '/dev'))
      return { refused: `a redirect to ${target.value} is refused in a dream` };
    const output = OUTPUTS.has(redirect.operator) || DUPLICATES.has(redirect.operator);
    if (!output) dream ||= sourced([target], place);
    if (!output || path === NULL) continue;
    if (outside(target, place))
      return {
        refused: `a redirect writes only inside ${place.root} in a dream, not ${target.value}`,
      };
    dream = true;
  }
  return dream;
}

function sourced(shaped: readonly Shape[], place: Place): boolean {
  return shaped.some(
    (arg) =>
      arg.value === '~' ||
      arg.value.startsWith('~/') ||
      within(resolved(arg.value, place.root, place.home), place.home)
  );
}

function command(node: Command, allow: Allow, place: Place): Checked {
  if (!node.name) return { refused: 'a redirect without a command is refused in a dream' };
  const name = shape(node.name);
  if (name.pattern || name.tilde)
    return { refused: 'a command name must be written out in a dream' };
  if (NEVER.has(name.value)) return { refused: `${name.value} never runs in a dream` };
  const args = node.args.map((arg) => shape(arg as Word));
  const named = [name.value, ...args.map((arg) => arg.value)];
  const denied = DENIED[name.value];
  const bad = denied ? args.find((arg) => denied(arg.value)) : undefined;
  if (bad) return { refused: `${name.value} ${bad.value} is refused in a dream` };
  const found = matched(named, allow);
  if (!found)
    return {
      refused: `${named.slice(0, name.value === 'wiki' ? 3 : 1).join(' ')} isn't allowed in a dream`,
    };
  if (NO_PATTERNS.has(name.value) && args.some((arg) => arg.pattern))
    return { refused: `${name.value} takes no patterns in a dream` };
  const wrote = found.kind === 'write' ? writeArgs(name.value, args, place) : null;
  if (wrote) return { refused: wrote };
  const redirected = redirects(node.redirects, place);
  if (typeof redirected === 'object') return redirected;
  const dream = found.kind !== 'read' || redirected || sourced(args, place);
  return { dream, name: name.value };
}

function commands(node: SyntaxNode, found: Command[]): void {
  forEachChild(node, (child) => {
    if (child.type === 'Command') found.push(child);
    else commands(child, found);
  });
}

export function judge(source: string, allow: Allow, place: Place): Judged {
  const script = parse(source);
  if (script.errors?.length)
    return { refused: `bash can't parse this: ${script.errors[0]?.message}` };
  const problem = scan(script);
  if (problem) return { refused: problem };
  const found: Command[] = [];
  commands(script, found);
  let dream = false;
  const names = new Set<string>();
  for (const node of found) {
    const checked = command(node, allow, place);
    if ('refused' in checked) return checked;
    dream ||= checked.dream;
    names.add(checked.name);
  }
  return { as: dream ? 'dream' : 'cone', names: [...names] };
}

export function allowedText(allow: Allow): string {
  return allow.commands.map((entry) => `\`${entry}\``).join(', ');
}

export function extraText(allow: Allow): string {
  const more = allow.tools.filter(
    (entry) => !DREAM_TOOLS.includes(entry) && !entry.startsWith(EXCLUDED)
  );
  if (!more.length) return '';
  const without = allow.tools.filter((entry) => entry.startsWith(EXCLUDED));
  const listed = more.map((entry) => `\`${entry}\``).join(', ');
  const except = without.length
    ? ` except ${without.map((entry) => `\`${entry.slice(EXCLUDED.length)}\``).join(', ')}`
    : '';
  const mcp = more.some(mcpTool)
    ? " MCP tools run in the SLICC worker, not as this dream's user, so the limits of the bundle don't hold them."
    : '';
  const codemode = more.includes(CODEMODE_TOOL)
    ? ' A codemode script reaches only the tools you may call, through the same checks.'
    : '';
  return `You may also call ${listed}${except}.${codemode}${mcp}`;
}
