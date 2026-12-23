export type Look = 'steers' | 'runs' | null;

const UNSEEN =
  /[\p{C}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\u2800]|[^\P{Zs} ]|(?:^|\/) | (?:\/|$)|\.(?:\/|$)/u;
const ELSEWHERE = /[\\:]/;
const HIDDEN = /[\p{Default_Ignorable_Code_Point}--[\u200C\u200D\uFE0E\uFE0F\uFEFF]]/v;

export const unseenIn = (path: string, mounted: boolean): boolean =>
  UNSEEN.test(path) || (mounted && ELSEWHERE.test(path));

export const hiddenIn = (text: string): boolean => HIDDEN.test(text);

export const folded = (name: string): string =>
  name.normalize('NFKC').toUpperCase().toLowerCase().normalize('NFKC');

export const partsOf = (path: string): string[] => folded(path).split('/').filter(Boolean);

const STEERS = [
  /^(?:agents|claude|gemini)(?:\..+)?\.md$/,
  /^(?:skill|memory|gelatiere|approvals|copilot-instructions)\.md$/,
  /^\.(?:cursorrules|windsurfrules|clinerules)$/,
];
const STEERING = new Set([
  'skills',
  '.agents',
  '.claude',
  '.codex',
  '.cursor',
  '.gemini',
  '.pi',
  '.slicc',
]);

const RUNS = [
  /^\./,
  /\.(?:sh|bash|zsh|fish|command|bat|cmd|ps1|exe|com|scpt|shtml|mk|plist|desktop|service|pth|code-workspace)$/,
  /\.(?:config|conf|workflow)\.[^.]+$/,
  /^(?:package|npm-shrinkwrap|composer|deno|turbo|nx|mcp)\.jsonc?$/,
  /(?:^|[.-])lock(?:\.|$)|\.lockb$/,
  /^(?:pyproject|cargo|pipfile)(?:\.toml)?$/,
  /^(?:setup|conftest|noxfile|sitecustomize|usercustomize)\.py$/,
  /^(?:setup\.cfg|tox\.ini|pytest\.ini|requirements.*\.txt)$/,
  /^(?:build\.rs|go\.(?:mod|sum)|binding\.gyp|pom\.xml|gradlew|crontab)$/,
  /^(?:build|settings)\.gradle(?:\.kts)?$/,
  /^cmakelists\.txt$|\.dockerfile$|^[a-z]+file$|^(?:gnumake|make|docker|container|gulp|grunt)file\./,
  /^(?:docker-)?compose(?:\..+)?\.ya?ml$|^(?:lefthook(?:-local)?|pnpm-workspace|taskfile|.*-pipelines|appveyor|cloudbuild)(?:\..+)?\.ya?ml$/,
];
const RUNNING = new Set(['cgi-bin', 'bin', 'node_modules', 'launchagents', 'launchdaemons']);

export function lookOf(path: string, runs: boolean): Look {
  const parts = partsOf(path);
  const name = parts.at(-1) ?? '';
  if (STEERS.some((one) => one.test(name)) || parts.some((part) => STEERING.has(part)))
    return 'steers';
  const known = RUNS.some((one) => one.test(name));
  const inside = parts.some((part) => part.startsWith('.') || RUNNING.has(part));
  return runs || known || inside ? 'runs' : null;
}

const OWN = new Set(['sprinkles', 'sessions']);

export const NOWHERE =
  'Pick a folder inside your home folder or a folder in /mnt, for example ~/from-guests.';
export const WHOLE = 'This is a whole home folder or /mnt itself. Pick a folder inside it.';
export const RESERVED = 'SLICC uses this folder itself. Pick another one.';
export const CONCEALED = "Hidden folders can't be picked.";
export const INSTALLED = 'Installed programs are in this folder. Pick another one.';
export const UNSEEN_NAME = "The folder's name has characters that can't be seen. Pick another one.";

export function placeProblem(real: string, homes: ReadonlySet<string>): string | null {
  const [top = '', second, ...inside] = real.split('/').filter(Boolean);
  const home = top === 'home' && second !== undefined && homes.has(`/home/${second}`);
  if (real === '/mnt' || real === '/home' || (home && !inside.length)) return WHOLE;
  if (!home && top !== 'mnt') return NOWHERE;
  const below = (home ? inside : [second as string, ...inside]).map(folded);
  if (unseenIn(real, !home)) return UNSEEN_NAME;
  if (below.some((part) => part.startsWith('.'))) return CONCEALED;
  if (home && OWN.has(below[0] as string)) return RESERVED;
  return below.includes('node_modules') ? INSTALLED : null;
}
