import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const LICENSES = /^(licen[cs]e|copying|notice)(\.(md|txt|markdown))?$/i;
const RULE = `\n\n${'-'.repeat(72)}\n\n`;
const MODULES = 'node_modules/';
const INSTALLED = `${MODULES}.package-lock.json`;
const FORMAT = 1;

export function packageOf(input) {
  const parts = input.split('/');
  const at = parts.lastIndexOf('node_modules');
  if (at < 0) return null;
  const size = parts[at + 1].startsWith('@') ? 2 : 1;
  return parts.slice(0, at + 1 + size).join('/');
}

export function closure(outputs, copies) {
  const held = new Map();
  const hold = (input, file) => {
    const dir = packageOf(input);
    if (dir) held.set(dir, (held.get(dir) ?? new Set()).add(file));
  };
  for (const [file, output] of Object.entries(outputs))
    for (const [input, { bytesInOutput }] of Object.entries(output.inputs))
      if (bytesInOutput > 0) hold(input, file);
  for (const { input, file } of copies) hold(input, file);
  return held;
}

export const heading = ({ name, version, license }) => `${name}@${version} (${license})`;

const json = async (path) => JSON.parse(await readFile(path, 'utf8'));
const key = ({ name, version, resolved, integrity, license }) =>
  [name, version, resolved, integrity, license].join('\0');

async function texts(dir) {
  const names = (await readdir(dir)).filter((one) => LICENSES.test(one)).sort();
  return Promise.all(names.map(async (name) => (await readFile(join(dir, name), 'utf8')).trim()));
}

const as = (one) => (one ? `${one.version} (${one.integrity ?? 'no integrity'})` : 'nothing');

function mismatches(dir, entry, locked, installed) {
  const id = `${entry.name}@${entry.version}`;
  const problems = entry.license ? [] : [`${id} names no license in its package.json`];
  if (!locked) return [...problems, `${id} is bundled from ${dir}, which package-lock.json lacks`];
  const name = locked.name ?? dir.split(MODULES).at(-1);
  if (name !== entry.name || locked.version !== entry.version)
    problems.push(
      `${id} is bundled from ${dir}, where package-lock.json has ${name}@${locked.version}`
    );
  if (!locked.resolved || !locked.integrity)
    problems.push(`${id} has no resolved URL or no integrity in package-lock.json`);
  const got = installed?.[dir];
  if (installed && (got?.version !== locked.version || got?.integrity !== locked.integrity))
    problems.push(
      `${id} in ${dir} was installed as ${as(got)}, but package-lock.json has ${as(locked)}: run npm ci`
    );
  return problems;
}

export function disagreements(inventory, notices) {
  const listed = new Set(JSON.parse(inventory).packages.map(heading));
  const body = notices.slice(notices.indexOf('\n\n') + 2);
  const noticed = new Set(
    body
      .split(RULE)
      .map((block) => block.split('\n')[0])
      .filter(Boolean)
  );
  return [
    ...[...listed]
      .filter((one) => !noticed.has(one))
      .map((one) => `${one} is in inventory.json but not in THIRD-PARTY-NOTICES.txt`),
    ...[...noticed]
      .filter((one) => !listed.has(one))
      .map((one) => `${one} is in THIRD-PARTY-NOTICES.txt but not in inventory.json`),
  ];
}

export async function bundled({ root, held, preamble }) {
  const lock = await json(join(root, 'package-lock.json'));
  const found = existsSync(join(root, INSTALLED));
  const installed = found ? ((await json(join(root, INSTALLED))).packages ?? {}) : undefined;
  const problems = found
    ? []
    : [`${INSTALLED} is missing, so what is installed can't be checked: run npm ci`];
  const entries = new Map();
  const blocks = [];
  for (const dir of [...held.keys()].sort()) {
    const pkg = await json(join(root, dir, 'package.json'));
    const locked = lock.packages?.[dir];
    const entry = {
      name: pkg.name,
      version: pkg.version,
      resolved: locked?.resolved,
      integrity: locked?.integrity,
      license: typeof pkg.license === 'string' ? pkg.license.trim() : '',
      files: [...held.get(dir)],
    };
    problems.push(...mismatches(dir, entry, locked, installed));
    const same = entries.get(key(entry));
    if (same) same.files.push(...entry.files);
    else entries.set(key(entry), entry);
    blocks.push([heading(entry), ...(await texts(join(root, dir)))].join('\n\n'));
  }
  const packages = [...entries]
    .sort(([one], [other]) => (one < other ? -1 : 1))
    .map(([, entry]) => ({ ...entry, files: [...new Set(entry.files)].sort() }));
  const inventory = `${JSON.stringify({ format: FORMAT, packages }, null, 2)}\n`;
  const notices = `${preamble}\n\n${blocks.join(RULE)}\n`;
  return { inventory, notices, problems: [...problems, ...disagreements(inventory, notices)] };
}
