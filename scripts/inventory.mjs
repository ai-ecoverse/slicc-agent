import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const LICENSES = /^(licen[cs]e|copying|notice)(\.(md|txt|markdown))?$/i;
const RULE = `\n\n${'-'.repeat(72)}\n\n`;
const MODULES = 'node_modules/';
const INSTALLED = `${MODULES}.package-lock.json`;
const INVENTORY = 'dist/vendor/inventory.json';
const NOTICES = 'dist/THIRD-PARTY-NOTICES.txt';
const FORMAT = 1;

function packageOf(input) {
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

const heading = ({ name, version, license }) => `${name}@${version} (${license})`;
const json = async (path) => JSON.parse(await readFile(path, 'utf8'));
const key = ({ name, version, resolved, integrity, license }) =>
  [name, version, resolved, integrity, license].join('\0');
const listing = (entry) => [key(entry), ...entry.files].join('\0');
const as = (one) => (one ? `${one.version} (${one.integrity ?? 'no integrity'})` : 'nothing');
const read = (dir, path) =>
  existsSync(join(dir, path)) ? readFile(join(dir, path), 'utf8') : undefined;

async function described({ held, lock, dir }) {
  const found = [];
  for (const path of [...held.keys()].sort()) {
    const pkg = await json(join(dir, path, 'package.json'));
    const locked = lock.packages?.[path];
    const entry = {
      name: pkg.name,
      version: pkg.version,
      resolved: locked?.resolved,
      integrity: locked?.integrity,
      license: typeof pkg.license === 'string' ? pkg.license.trim() : '',
      files: [...held.get(path)],
    };
    found.push({ path, locked, entry });
  }
  return found;
}

function listed(found) {
  const entries = new Map();
  for (const { entry } of found) {
    const same = entries.get(key(entry));
    if (same) same.files.push(...entry.files);
    else entries.set(key(entry), { ...entry, files: [...entry.files] });
  }
  return [...entries]
    .sort(([one], [other]) => (one < other ? -1 : 1))
    .map(([, entry]) => ({ ...entry, files: [...new Set(entry.files)].sort() }));
}

function mismatches({ path, entry, locked }, installed) {
  const id = `${entry.name}@${entry.version}`;
  const problems = entry.license ? [] : [`${id} names no license in its package.json`];
  if (!locked) return [...problems, `${id} is bundled from ${path}, which package-lock.json lacks`];
  const name = locked.name ?? path.split(MODULES).at(-1);
  if (name !== entry.name || locked.version !== entry.version)
    problems.push(
      `${id} is bundled from ${path}, where package-lock.json has ${name}@${locked.version}`
    );
  if (!locked.resolved || !locked.integrity)
    problems.push(`${id} has no resolved URL or no integrity in package-lock.json`);
  const got = installed?.[path];
  if (installed && (got?.version !== locked.version || got?.integrity !== locked.integrity))
    problems.push(
      `${id} in ${path} was installed as ${as(got)}, but package-lock.json has ${as(locked)}: run npm ci`
    );
  return problems;
}

function stale(expected, written) {
  const want = new Set(expected.map(listing));
  const have = new Set(written.packages.map(listing));
  return [
    ...(written.format === FORMAT
      ? []
      : [`${INVENTORY} has format ${written.format}, not ${FORMAT}`]),
    ...expected
      .filter((entry) => !have.has(listing(entry)))
      .map(
        (entry) =>
          `${INVENTORY} doesn't list ${entry.name}@${entry.version} as package-lock.json locks it, with the files that hold it`
      ),
    ...written.packages
      .filter((entry) => !want.has(listing(entry)))
      .map((entry) => `${INVENTORY} lists ${entry.name}@${entry.version}, which isn't bundled so`),
  ];
}

function disagreements(inventory, notices) {
  const listings = new Set(inventory.packages.map(heading));
  const noticed = new Set(
    notices
      .slice(notices.indexOf('\n\n') + 2)
      .split(RULE)
      .map((block) => block.split('\n')[0])
      .filter(Boolean)
  );
  return [
    ...[...listings]
      .filter((one) => !noticed.has(one))
      .map((one) => `${one} is in ${INVENTORY} but not in ${NOTICES}`),
    ...[...noticed]
      .filter((one) => !listings.has(one))
      .map((one) => `${one} is in ${NOTICES} but not in ${INVENTORY}`),
  ];
}

export async function check({ held, lock, dir }) {
  const record = await read(dir, INSTALLED);
  const installed = record === undefined ? undefined : (JSON.parse(record).packages ?? {});
  const problems =
    record === undefined
      ? [`${INSTALLED} is missing, so what is installed can't be checked: run npm ci`]
      : [];
  const found = await described({ held, lock, dir });
  for (const one of found) problems.push(...mismatches(one, installed));
  const inventory = await read(dir, INVENTORY);
  const notices = await read(dir, NOTICES);
  if (inventory === undefined || notices === undefined)
    problems.push(`${INVENTORY} or ${NOTICES} is missing`);
  else {
    const written = JSON.parse(inventory);
    problems.push(...stale(listed(found), written), ...disagreements(written, notices));
  }
  if (problems.length)
    throw new Error(`the bundled packages fail their checks:\n  ${problems.join('\n  ')}`);
}

export async function publish({ held, lock, dir, preamble }) {
  const found = await described({ held, lock, dir });
  const blocks = [];
  for (const { path, entry } of found) {
    const names = (await readdir(join(dir, path))).filter((one) => LICENSES.test(one)).sort();
    const texts = [];
    for (const name of names) texts.push((await readFile(join(dir, path, name), 'utf8')).trim());
    blocks.push([heading(entry), ...texts].join('\n\n'));
  }
  await mkdir(join(dir, dirname(INVENTORY)), { recursive: true });
  await writeFile(join(dir, NOTICES), `${preamble}\n\n${blocks.join(RULE)}\n`);
  await writeFile(
    join(dir, INVENTORY),
    `${JSON.stringify({ format: FORMAT, packages: listed(found) }, null, 2)}\n`
  );
  await check({ held, lock, dir });
}
