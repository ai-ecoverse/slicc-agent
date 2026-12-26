import type { Context } from '@earendil-works/chord/context';
import type { Extension, Registry } from '@earendil-works/pi-durable';
import type { ExecutionEnv, FileWatcher } from '@earendil-works/pi-durable/env';
import type { Trust } from '../files/trust.ts';
import { dirname } from '../kernel/paths.ts';
import type { Licks } from '../licks/licks.ts';
import {
  component,
  loadPlugins,
  PLUGINS_DIR,
  type PluginPlace,
  pluginsOf,
} from '../plugins/plugins.ts';
import { PACKAGE_ROOTS, type PiPackages, piPackages } from '../roles/roles.ts';
import type { Command, PrivateRevision } from '../services.ts';
import { createState, type State } from '../state.ts';
import { skillsExtension } from './listed.ts';
import { settling } from './settle.ts';
import {
  type Diagnostic,
  expandSkillCommand,
  labelPackages,
  loadSkills,
  type Skill,
  type SkillRoot,
} from './skills.ts';
import { expandPromptTemplate, loadTemplates, type PromptTemplate } from './templates.ts';

export const BUILTIN_SKILLS = [
  'agent',
  'browser',
  'gelatiere',
  'licks',
  'memory',
  'skill-authoring',
  'sprinkles',
  'welcome',
];
export const BUILTIN_PROMPTS = ['parallel-review', 'review-loop'];
export const SKILLS_DIR = '/var/lib/slicc/agent/skills';
export const PROMPTS_DIR = '/var/lib/slicc/agent/prompts';
export const GLOBAL_DIR = '/usr/share/skills';
export const RELOAD_MS = 300;
const USER_PACKAGES = '/opt/user/node_modules';

export interface SkillsRuntime {
  readonly commands: State<Command[]>;
  skills(): readonly Skill[];
  dirs(): string[];
  templates(): readonly PromptTemplate[];
  readonly privateRevision: State<PrivateRevision>;
  commandsFor(agentId: string): Command[];
  expand(text: string, context: Context, conversationId?: number): Promise<string>;
  reload(context: Context): Promise<void>;
  close(context: Context): Promise<void>;
}

export interface SkillsAttach {
  env: ExecutionEnv;
  home: string;
  agentDir?: string;
  assets?: (path: string) => Promise<string>;
  reloadMs: number;
  people?: SkillPeople;
  trust: Pick<Trust, 'uses' | 'used' | 'changed' | 'back' | 'marks' | 'touched'>;
}

export interface SkillPeople {
  homes(): readonly string[];
  homeOf(conversationId: number | undefined): string | undefined;
  envOf(home: string): Promise<ExecutionEnv | undefined>;
  homeOfAgent(agentId: string): string | undefined;
}

export function userRoots(homes: readonly string[]): SkillRoot[] {
  return homes.flatMap((home) => [
    { dir: `${home}/.pi/agent/skills`, source: 'user' as const },
    { dir: `${home}/.agents/skills`, source: 'user' as const },
  ]);
}

export interface SkillsSetup {
  extension: Extension;
  attach(options: SkillsAttach, context: Context): Promise<SkillsRuntime>;
}

type Manifest = { pi?: { skills?: unknown; prompts?: unknown } };

export function piResources(dir: string, text: string, kind: 'skills' | 'prompts'): string[] {
  let manifest: Manifest;
  try {
    manifest = JSON.parse(text) as Manifest;
  } catch {
    return [];
  }
  const listed = manifest.pi?.[kind];
  const paths = Array.isArray(listed) ? listed : typeof listed === 'string' ? [listed] : [];
  return paths
    .filter((path): path is string => typeof path === 'string')
    .map((path) => `${dir}/${path.replace(/^\.\//, '').replace(/\/$/, '')}`);
}

function packaged(found: PiPackages, kind: 'skills' | 'prompts') {
  return found.packages.flatMap(({ dir, manifest }) => piResources(dir, manifest, kind));
}

async function installBuiltins(
  env: ExecutionEnv,
  assets: (path: string) => Promise<string>,
  context: Context
): Promise<void> {
  await env.remove(SKILLS_DIR, { recursive: true, force: true }, context);
  await env.remove(PROMPTS_DIR, { recursive: true, force: true }, context);
  for (const name of BUILTIN_SKILLS) {
    const text = await assets(`packages/vfs-root/skills/${name}/SKILL.md`).catch(() => undefined);
    if (text === undefined) continue;
    await env.createDir(`${SKILLS_DIR}/${name}`, { recursive: true }, context);
    await env.writeFile(`${SKILLS_DIR}/${name}/SKILL.md`, text, context);
  }
  await env.createDir(PROMPTS_DIR, { recursive: true }, context);
  for (const name of BUILTIN_PROMPTS) {
    const text = await assets(`packages/vfs-root/prompts/${name}.md`).catch(() => undefined);
    if (text !== undefined) await env.writeFile(`${PROMPTS_DIR}/${name}.md`, text, context);
  }
}

export interface PluginRoots {
  roots(place: string): SkillRoot[];
  problems: Diagnostic[];
}

export async function pluginSkillRoots(
  places: readonly PluginPlace[],
  context: Context
): Promise<PluginRoots> {
  const found = await loadPlugins(places, context);
  const problems = found.problems.map((problem) => ({ ...problem, plugin: true }));
  const roots: { place: string; root: SkillRoot }[] = [];
  for (const plugin of found.plugins) {
    const skills = await component(plugin, 'skills', 'directory', context);
    if (skills.problem) problems.push({ ...skills.problem, plugin: true });
    if (!skills.real) continue;
    const { name, version, root } = plugin;
    roots.push({
      place: plugin.place,
      root: {
        dir: `${plugin.dir}/skills`,
        source: 'plugin',
        plugin: { name, root, ...(version === undefined ? {} : { version }) },
      },
    });
  }
  return {
    roots: (place) => roots.filter((item) => item.place === place).map((item) => item.root),
    problems,
  };
}

function globalRoots(found: PluginRoots): SkillRoot[] {
  return [{ dir: GLOBAL_DIR, source: 'global' }, ...found.roots(PLUGINS_DIR)];
}

export async function ownRoots(
  files: PluginPlace['files'],
  own: { home: string; dir?: string } | undefined,
  tail: readonly SkillRoot[],
  context: Context
): Promise<{ roots: SkillRoot[]; problems: Diagnostic[] }> {
  const everyone = { dir: PLUGINS_DIR, files };
  if (!own) {
    const found = await pluginSkillRoots([everyone], context);
    return { roots: [...globalRoots(found), ...tail], problems: found.problems };
  }
  const mine = { dir: pluginsOf(own.home), files };
  const found = await pluginSkillRoots([mine, everyone], context);
  const skills: SkillRoot[] = own.dir
    ? [
        { dir: `${own.dir}/skills`, source: 'user' },
        { dir: `${own.home}/.agents/skills`, source: 'user' },
      ]
    : userRoots([own.home]);
  return {
    roots: [...skills, ...found.roots(mine.dir), ...globalRoots(found), ...tail],
    problems: found.problems,
  };
}

function shownPath(path: string, home: string): string {
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

export function pluginLick(problem: Diagnostic, home: string) {
  const path = shownPath(problem.path, home);
  return {
    channel: 'fswatch' as const,
    source: `plugins:${path}`,
    title: `Agent Plugin problem: ${path}`,
    text: problem.message,
    body: 'How SLICC loads Agent Plugins is in the slicc-agent README.',
    target: 'cone' as const,
    severity: 'warn' as const,
    eventId: `${path}\n${problem.message}`,
  };
}

export function problemLick(problem: Diagnostic, home: string) {
  if (problem.plugin) return pluginLick(problem, home);
  const path = shownPath(problem.path, home);
  return {
    channel: 'fswatch' as const,
    source: `skills:${path}`,
    title: `Skill or prompt template problem: ${path}`,
    text: problem.message,
    body: 'The file is used with this problem, or skipped if it has no description.\nThe rules are in the slicc-agent README.',
    target: 'cone' as const,
    severity: 'warn' as const,
    eventId: `${path}\n${problem.message}`,
  };
}

export const SECRETS_ACTION: Command = {
  name: 'secrets',
  description: 'List the secrets the agent can use, and where each works',
  kind: 'action',
};

export function commandsOf(
  skills: readonly Skill[],
  templates: readonly PromptTemplate[]
): Command[] {
  return [
    ...templates.map((template) => ({
      name: template.name,
      description: template.description,
      kind: 'prompt' as const,
    })),
    ...skills.map((skill) => ({
      name: `skill:${skill.name}`,
      description: skill.description,
      kind: 'skill' as const,
      ...(skill.source ? { source: skill.source } : {}),
      ...(skill.package ? { package: skill.package } : {}),
      ...(skill.plugin ? { plugin: skill.plugin } : {}),
    })),
    SECRETS_ACTION,
  ];
}

async function userPackageTargets(env: ExecutionEnv, using: Context) {
  const listed = await env.listDir(USER_PACKAGES, using);
  if (listed.ok)
    return [
      { path: USER_PACKAGES },
      ...listed.value
        .filter((entry) => entry.name.startsWith('@'))
        .map((entry) => ({ path: `${USER_PACKAGES}/${entry.name}` })),
    ];
  let path = dirname(USER_PACKAGES);
  while (path !== '/' && !(await env.listDir(path, using)).ok) path = dirname(path);
  return [{ path }];
}

async function loadHomes(
  { people, trust }: Pick<SkillsAttach, 'people' | 'trust'>,
  tail: readonly SkillRoot[],
  left: Set<string>,
  context: Context
): Promise<{ skills: Map<string, Skill[]>; problems: Diagnostic[] }> {
  const loaded = new Map<string, Skill[]>();
  const all: Diagnostic[] = [];
  for (const home of people?.homes() ?? []) {
    const files = await people?.envOf(home);
    if (!files) continue;
    const { roots, problems } = await ownRoots(files, { home }, tail, context);
    const found = await loadSkills(files, roots, context, settling(trust, files, context, left));
    const skills = await labelPackages(files, found.skills, context);
    if (!people?.homes().includes(home)) continue;
    loaded.set(home, skills);
    all.push(...problems, ...found.diagnostics);
  }
  return { skills: loaded, problems: all };
}

export function setupSkills(registry: Registry, licks: Licks): SkillsSetup {
  let current: Skill[] = [];
  let own = new Map<string, Skill[]>();
  let people: SkillPeople | undefined;
  const mine = (conversationId: number | undefined) => {
    const at = people?.homeOf(conversationId);
    return (at ? own.get(at) : undefined) ?? current;
  };
  const { extension, follow, named } = skillsExtension(mine);
  registry.install(extension);
  return {
    extension,
    async attach(options, context) {
      const { env, home } = options;
      const dir = options.agentDir ?? `${home}/.pi/agent`;
      people = options.people;
      const homes = () => options.people?.homes() ?? [];
      if (options.assets)
        await installBuiltins(env, options.assets, context).catch(() => undefined);
      await env.exec(`mkdir -p ${GLOBAL_DIR} && chmod 755 ${GLOBAL_DIR}`, undefined, context);
      let templates: PromptTemplate[] = [];
      const commands = createState<Command[]>([]);
      const privateRevision = createState<PrivateRevision>({ revision: 0 });
      let privateKey = '[]';
      const reported = new Set<string>();
      let left = new Set<string>();
      const settledBy = async (path: string, started: number) => {
        const at = await options.trust.touched(path);
        return at <= started - options.reloadMs || at > Date.now();
      };
      const scan = async (using: Context): Promise<boolean> => {
        const started = Date.now();
        let unsettled = false;
        const out = new Set<string>();
        const packages = await piPackages(env, PACKAGE_ROOTS, using);
        const tail: SkillRoot[] = [
          { dir: SKILLS_DIR, source: 'builtin' },
          ...packaged(packages, 'skills').map((dir) => ({ dir, source: 'package' as const })),
        ];
        const shared = await ownRoots(env, options.people ? undefined : { home, dir }, tail, using);
        const loaded = await loadSkills(
          env,
          shared.roots,
          using,
          settling(options.trust, env, using, out)
        );
        loaded.diagnostics.unshift(...shared.problems);
        const theirs = await loadHomes(options, tail, out, using);
        loaded.diagnostics.push(...theirs.problems);
        own = theirs.skills;
        left = out;
        const key = JSON.stringify(
          [...own].map(([at, skills]) => [
            at,
            skills.map((skill) => [skill.name, skill.description]),
          ])
        );
        if (key !== privateKey) {
          privateKey = key;
          privateRevision.replace(using, { revision: privateRevision.value.revision + 1 });
        }
        const prompts = await loadTemplates(
          env,
          [`${dir}/prompts`, PROMPTS_DIR, ...packaged(packages, 'prompts')],
          using
        );
        current = await labelPackages(env, loaded.skills, using);
        templates = prompts.templates;
        commands.replace(using, commandsOf(current, templates));
        for (const problem of [
          ...packages.skipped,
          ...loaded.diagnostics,
          ...prompts.diagnostics,
        ]) {
          const key = `${problem.path}\n${problem.message}`;
          if (reported.has(key)) continue;
          reported.add(key);
          if (!(await settledBy(problem.path, started))) {
            reported.delete(key);
            unsettled = true;
            continue;
          }
          const taints = await options.trust.marks(problem.path, using);
          await licks
            .deliver(
              {
                ...problemLick(problem, home),
                ...(taints.length ? { taints, followUp: true } : {}),
              },
              using
            )
            .catch(() => undefined);
        }
        return unsettled;
      };
      const unsettled = await scan(context);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const refresh = async () => {
        await watch(context);
        await reload(context);
      };
      const schedule = () => {
        clearTimeout(timer);
        timer = setTimeout(() => void refresh().catch(() => undefined), options.reloadMs);
      };
      const reload = async (using: Context) => {
        if (await scan(using)) schedule();
      };
      follow({ trust: options.trust, reload, left: () => left });
      let watcher: FileWatcher | undefined;
      let seen = '';
      const watch = async (using: Context) => {
        const extra = options.people
          ? [
              ...userRoots(homes()).map((root) => ({ path: root.dir, recursive: true })),
              ...homes().map((at) => ({ path: pluginsOf(at), recursive: true })),
            ]
          : [
              { path: `${dir}/skills`, recursive: true },
              { path: `${home}/.agents/skills`, recursive: true },
              { path: pluginsOf(home), recursive: true },
            ];
        const packageTargets = await userPackageTargets(env, using);
        const key = JSON.stringify([extra, packageTargets]);
        if (key === seen) return;
        seen = key;
        await watcher?.stop(using);
        const watched = await env.watch(
          [
            { path: GLOBAL_DIR, recursive: true },
            { path: PLUGINS_DIR, recursive: true },
            { path: `${dir}/prompts` },
            ...packageTargets,
            ...extra,
          ],
          schedule,
          using
        );
        watcher = watched.ok ? watched.value : undefined;
      };
      await watch(context);
      if (unsettled) schedule();
      return {
        commands,
        skills: () => current,
        dirs: () => current.map((skill) => skill.baseDir),
        templates: () => templates,
        privateRevision,
        commandsFor(agentId) {
          const at = people?.homeOfAgent(agentId);
          return commandsOf((at ? own.get(at) : undefined) ?? current, templates);
        },
        async expand(text, using, conversationId) {
          const at = people?.homeOf(conversationId);
          const files = at ? await people?.envOf(at) : env;
          if (!files) return text;
          const skills = await named(text, conversationId, using);
          const expanded = await expandSkillCommand(
            text,
            skills,
            files,
            using,
            settling(options.trust, files, using)
          );
          return expanded === text ? expandPromptTemplate(text, templates) : expanded;
        },
        async reload(using) {
          await watch(using);
          await reload(using);
        },
        async close(using) {
          clearTimeout(timer);
          await watcher?.stop(using);
        },
      };
    },
  };
}
