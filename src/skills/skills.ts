import type { Context } from '@earendil-works/chord/context';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { shaOf } from '../files/digest.ts';
import { locate } from '../plugins/plugins.ts';
import { parseFrontmatter } from '../roles/frontmatter.ts';

export const MAX_NAME_LENGTH = 64;
export const MAX_DESCRIPTION_LENGTH = 1024;

export type SkillFiles = Pick<
  ExecutionEnv,
  'readTextFile' | 'readBinaryFile' | 'listDir' | 'canonicalPath' | 'fileInfo'
>;

export type Allow = (skill: Skill) => Promise<Skill | undefined>;

export type SkillSource = 'user' | 'global' | 'package' | 'builtin' | 'plugin';

export const PNPM_DIR = '/usr/local/share/pnpm/';

export interface SkillPackage {
  name: string;
  version?: string;
}

export interface Skill {
  name: string;
  description: string;
  filePath: string;
  baseDir: string;
  source: SkillSource;
  disableModelInvocation: boolean;
  sha: string;
  package?: SkillPackage;
  plugin?: SkillPackage;
}

export interface Diagnostic {
  path: string;
  message: string;
  plugin?: boolean;
}

export interface Loaded {
  skills: Skill[];
  diagnostics: Diagnostic[];
}

export interface SkillRoot {
  dir: string;
  source: SkillSource;
  plugin?: SkillPackage & { root: string };
}

function dirname(path: string): string {
  return path.slice(0, path.lastIndexOf('/')) || '/';
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

export function validateName(name: string): string[] {
  const errors: string[] = [];
  if (name.length > MAX_NAME_LENGTH)
    errors.push(`name exceeds ${MAX_NAME_LENGTH} characters (${name.length})`);
  if (!/^[a-z0-9-]+$/.test(name))
    errors.push('name contains invalid characters (must be lowercase a-z, 0-9, hyphens only)');
  if (name.startsWith('-') || name.endsWith('-'))
    errors.push('name must not start or end with a hyphen');
  if (name.includes('--')) errors.push('name must not contain consecutive hyphens');
  return errors;
}

function validateDescription(description: unknown): string[] {
  if (typeof description !== 'string' || description.trim() === '')
    return ['description is required'];
  if (description.length > MAX_DESCRIPTION_LENGTH)
    return [`description exceeds ${MAX_DESCRIPTION_LENGTH} characters (${description.length})`];
  return [];
}

const HIDE = 'disable-model-invocation';

export function skillFromText(
  text: string,
  filePath: string,
  source: SkillSource,
  sha = ''
): Loaded {
  const declared = basename(filePath) === 'SKILL.md';
  const { fields, problems, indented } = parseFrontmatter(text, [], [HIDE], [HIDE]);
  const misplaced = indented?.[HIDE];
  const hidden = misplaced !== undefined && misplaced !== 'false';
  const diagnostics: Diagnostic[] = [];
  const description = typeof fields.description === 'string' ? fields.description.trim() : '';
  if (!declared && !description) return { skills: [], diagnostics };
  for (const problem of problems.filter((item) => !item.includes('nested values')))
    diagnostics.push({ path: filePath, message: problem });
  if (hidden)
    diagnostics.push({
      path: filePath,
      message: `"${HIDE}" is indented under another line, so the skill isn't offered to the model; start the line at the left edge`,
    });
  for (const message of validateDescription(description))
    diagnostics.push({ path: filePath, message });
  const baseDir = dirname(filePath);
  const name = (typeof fields.name === 'string' && fields.name) || basename(baseDir);
  for (const message of validateName(name)) diagnostics.push({ path: filePath, message });
  if (!description) return { skills: [], diagnostics };
  const skill: Skill = {
    name,
    description,
    filePath,
    baseDir,
    source,
    disableModelInvocation: hidden || fields[HIDE] === true,
    sha,
  };
  return { skills: [skill], diagnostics };
}

async function skillFromBytes(
  bytes: Uint8Array,
  filePath: string,
  source: SkillSource
): Promise<Loaded> {
  return skillFromText(new TextDecoder().decode(bytes), filePath, source, await shaOf(bytes));
}

export async function readSkill(
  files: SkillFiles,
  { filePath, source, plugin }: Skill,
  context: Context
): Promise<Skill | undefined> {
  const read = await files.readBinaryFile(filePath, context);
  if (!read.ok) return undefined;
  const [skill] = (await skillFromBytes(read.value, filePath, source)).skills;
  return skill && plugin ? { ...skill, plugin } : skill;
}

async function loadFile(
  files: SkillFiles,
  filePath: string,
  source: SkillSource,
  context: Context
): Promise<Loaded> {
  const read = await files.readBinaryFile(filePath, context);
  if (!read.ok)
    return { skills: [], diagnostics: [{ path: filePath, message: read.error.message }] };
  return skillFromBytes(read.value, filePath, source);
}

export async function loadSkillsFromDir(
  files: SkillFiles,
  dir: string,
  source: SkillSource,
  context: Context,
  root = true,
  visited = new Set<string>()
): Promise<Loaded> {
  const out: Loaded = { skills: [], diagnostics: [] };
  const real = await files.canonicalPath(dir, context);
  const key = real.ok ? real.value : dir;
  if (visited.has(key)) return out;
  visited.add(key);
  const listed = await files.listDir(dir, context);
  if (!listed.ok) return out;
  const merge = (found: Loaded) => {
    out.skills.push(...found.skills);
    out.diagnostics.push(...found.diagnostics);
  };
  if (listed.value.some((entry) => entry.name === 'SKILL.md' && entry.kind !== 'directory')) {
    merge(await loadFile(files, `${dir}/SKILL.md`, source, context));
    return out;
  }
  const entries = [...listed.value].sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const path = `${dir}/${entry.name}`;
    if (entry.kind === 'directory' || entry.kind === 'symlink')
      merge(await loadSkillsFromDir(files, path, source, context, false, visited));
    if (entry.kind !== 'directory' && root && entry.name.endsWith('.md'))
      merge(await loadFile(files, path, source, context));
  }
  return out;
}

async function pluginSkills(
  files: SkillFiles,
  dir: string,
  plugin: SkillPackage & { root: string },
  context: Context
): Promise<Loaded> {
  const out: Loaded = { skills: [], diagnostics: [] };
  const listed = await files.listDir(dir, context);
  if (!listed.ok) return out;
  const { root, ...named } = plugin;
  const entries = [...listed.value].sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.kind === 'file') continue;
    const path = `${dir}/${entry.name}/SKILL.md`;
    const found = await locate(files, root, path, context);
    if (found?.outside) {
      const message = 'SKILL.md resolves outside its Agent Plugin, so the skill is skipped';
      out.diagnostics.push({ path, message, plugin: true });
    }
    if (!found || found.outside || found.kind !== 'file') continue;
    const read = await files.readBinaryFile(found.real, context);
    const loaded = read.ok
      ? await skillFromBytes(read.value, path, 'plugin')
      : { skills: [], diagnostics: [{ path, message: read.error.message }] };
    out.diagnostics.push(...loaded.diagnostics.map((item) => ({ ...item, plugin: true })));
    for (const skill of loaded.skills) {
      if (validateName(skill.name).length || skill.description.length > MAX_DESCRIPTION_LENGTH)
        out.diagnostics.push({
          path,
          message: "the skill doesn't follow the Agent Skills specification, so it is skipped",
          plugin: true,
        });
      else out.skills.push({ ...skill, plugin: named });
    }
  }
  return out;
}

export async function loadSkills(
  files: SkillFiles,
  roots: readonly SkillRoot[],
  context: Context,
  allow: Allow = async (skill) => skill
): Promise<Loaded> {
  const byName = new Map<string, Skill>();
  const seen = new Set<string>();
  const diagnostics: Diagnostic[] = [];
  const collisions: Diagnostic[] = [];
  for (const root of roots) {
    const found = root.plugin
      ? await pluginSkills(files, root.dir, root.plugin, context)
      : await loadSkillsFromDir(files, root.dir, root.source, context);
    diagnostics.push(...found.diagnostics);
    for (const candidate of found.skills) {
      const skill = seen.has(candidate.filePath) ? undefined : await allow(candidate);
      if (!skill) continue;
      const existing = byName.get(skill.name);
      if (existing)
        collisions.push({
          path: skill.filePath,
          message: `name "${skill.name}" collision; ${existing.filePath} is used`,
        });
      else {
        byName.set(skill.name, skill);
        seen.add(skill.filePath);
      }
    }
  }
  return { skills: [...byName.values()], diagnostics: [...diagnostics, ...collisions] };
}

async function packageAt(
  files: SkillFiles,
  real: string,
  context: Context
): Promise<SkillPackage | undefined> {
  for (let dir = real; dir.startsWith(PNPM_DIR); dir = dirname(dir)) {
    const read = await files.readTextFile(`${dir}/package.json`, context);
    if (!read.ok) continue;
    let manifest: { name?: unknown; version?: unknown };
    try {
      manifest = JSON.parse(read.value);
    } catch {
      continue;
    }
    if (typeof manifest.name !== 'string') continue;
    return {
      name: manifest.name,
      ...(typeof manifest.version === 'string' ? { version: manifest.version } : {}),
    };
  }
  return undefined;
}

export async function labelPackages(
  files: SkillFiles,
  skills: readonly Skill[],
  context: Context
): Promise<Skill[]> {
  return Promise.all(
    skills.map(async (skill) => {
      if (skill.source !== 'global') return skill;
      const real = await files.canonicalPath(skill.baseDir, context);
      const found = real.ok ? await packageAt(files, real.value, context) : undefined;
      return found ? { ...skill, source: 'package' as const, package: found } : skill;
    })
  );
}

function escapeText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttribute(text: string): string {
  return escapeText(text).replace(/"/g, '&quot;');
}

export function formatSkillsForPrompt(skills: readonly Skill[]): string {
  const visible = skills.filter((skill) => !skill.disableModelInvocation);
  if (!visible.length) return '';
  return [
    "When a task matches a skill's description, read the skill's file with the read tool, and resolve relative paths in it against the skill's folder.",
    '',
    '<available_skills>',
    ...visible.map(
      (skill) =>
        `<skill name="${escapeAttribute(skill.name)}" location="${escapeAttribute(skill.filePath)}">${escapeText(skill.description)}</skill>`
    ),
    '</available_skills>',
  ].join('\n');
}

export async function expandSkillCommand(
  text: string,
  skills: readonly Skill[],
  files: SkillFiles,
  context: Context,
  allow: Allow = async (skill) => skill
): Promise<string> {
  if (!text.startsWith('/skill:')) return text;
  const space = text.indexOf(' ');
  const name = space === -1 ? text.slice(7) : text.slice(7, space);
  const args = space === -1 ? '' : text.slice(space + 1).trim();
  const skill = skills.find((candidate) => candidate.name === name);
  if (!skill) return text;
  let bytes: Uint8Array;
  for (;;) {
    const read = await files.readBinaryFile(skill.filePath, context);
    if (!read.ok) return text;
    bytes = read.value;
    const sha = await shaOf(bytes);
    const found = await allow({ ...skill, sha });
    if (!found) return text;
    if (found.sha === sha) break;
  }
  const body = parseFrontmatter(new TextDecoder().decode(bytes)).body.trim();
  const block = `<skill name="${skill.name}" location="${skill.filePath}">\nReferences are relative to ${skill.baseDir}.\n\n${body}\n</skill>`;
  return args ? `${block}\n\n${args}` : block;
}
