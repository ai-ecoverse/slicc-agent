import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { check, closure, publish } from '../../scripts/inventory.mjs';

const scratch = mkdtempSync(join(tmpdir(), 'slicc-agent-bundle-check-'));
after(() => rmSync(scratch, { recursive: true, force: true }));
let count = 0;

const PREAMBLE = 'fixture bundles these packages into dist/vendor/ and its modules.';
const PAD = 'node_modules/left-pad';
const WASM = 'node_modules/@fixture/wasm';
const NESTED = 'node_modules/@fixture/wasm/node_modules/left-pad';
const outputs = {
  'dist/vendor/chunk-PAD.js': {
    inputs: {
      [`${PAD}/index.js`]: { bytesInOutput: 120 },
      'node_modules/shaken/index.js': { bytesInOutput: 0 },
      'src/own.ts': { bytesInOutput: 40 },
    },
  },
  'dist/sqlite.js': { inputs: { [`${NESTED}/index.js`]: { bytesInOutput: 80 } } },
};
const copies = [{ input: `${WASM}/dist/fixture.wasm`, file: 'dist/vendor/fixture.wasm' }];
const held = closure(outputs, copies);
const locked = (name, version) => ({
  version,
  resolved: `https://registry.npmjs.org/${name}/-/${name.split('/').at(-1)}-${version}.tgz`,
  integrity: `sha512-${Buffer.from(`${name}@${version}`).toString('base64')}`,
});
const tree = () => ({
  lock: {
    lockfileVersion: 3,
    packages: {
      '': { name: 'fixture', version: '1.0.0' },
      [PAD]: locked('left-pad', '1.3.0'),
      [WASM]: locked('@fixture/wasm', '2.0.0'),
      [NESTED]: locked('left-pad', '1.3.0'),
    },
  },
  manifests: {
    [PAD]: { name: 'left-pad', version: '1.3.0', license: 'MIT' },
    [WASM]: { name: '@fixture/wasm', version: '2.0.0', license: 'Apache-2.0 OR MIT' },
    [NESTED]: { name: 'left-pad', version: '1.3.0', license: 'MIT' },
  },
});

function stage(change = () => {}) {
  const shape = tree();
  shape.installed = structuredClone(shape.lock);
  change(shape);
  const dir = join(scratch, String(count++));
  for (const [path, manifest] of Object.entries(shape.manifests)) {
    mkdirSync(join(dir, path), { recursive: true });
    writeFileSync(join(dir, path, 'package.json'), JSON.stringify(manifest));
    writeFileSync(join(dir, path, 'LICENSE'), `license of ${path}\n`);
  }
  if (shape.installed)
    writeFileSync(join(dir, 'node_modules/.package-lock.json'), JSON.stringify(shape.installed));
  return { held, lock: shape.lock, dir, preamble: PREAMBLE };
}

const written = (dir, path) => readFileSync(join(dir, path), 'utf8');

test("a build of a staged tree whose bundled packages are installed as package-lock.json locks them, each naming a license, writes an inventory of each package's locked version, resolved URL and integrity, its license and the files that hold it, writes notices that agree, passes its check, and writes the same bytes each time", async () => {
  const staged = stage();
  await publish(staged);
  const inventory = written(staged.dir, 'dist/vendor/inventory.json');
  const { lock } = tree();
  const entry = (path, name, license, files) => ({
    name,
    version: lock.packages[path].version,
    resolved: lock.packages[path].resolved,
    integrity: lock.packages[path].integrity,
    license,
    files,
  });
  assert.deepEqual(JSON.parse(inventory), {
    format: 1,
    packages: [
      entry(WASM, '@fixture/wasm', 'Apache-2.0 OR MIT', ['dist/vendor/fixture.wasm']),
      entry(PAD, 'left-pad', 'MIT', ['dist/sqlite.js', 'dist/vendor/chunk-PAD.js']),
    ],
  });
  const notices = written(staged.dir, 'dist/THIRD-PARTY-NOTICES.txt');
  assert.ok(notices.startsWith(`${PREAMBLE}\n\n`));
  for (const heading of ['@fixture/wasm@2.0.0 (Apache-2.0 OR MIT)', 'left-pad@1.3.0 (MIT)'])
    assert.ok(notices.includes(`${heading}\n\nlicense of`), heading);
  await publish(staged);
  assert.equal(written(staged.dir, 'dist/vendor/inventory.json'), inventory);
  assert.equal(written(staged.dir, 'dist/THIRD-PARTY-NOTICES.txt'), notices);
  await check(staged);
});

const failures = [
  {
    when: 'a bundled package is installed at another version than package-lock.json locks',
    change: ({ manifests, installed }) => {
      manifests[PAD].version = '1.3.1';
      installed.packages[PAD].version = '1.3.1';
    },
    says: [
      'left-pad@1.3.1 is bundled from node_modules/left-pad, where package-lock.json has left-pad@1.3.0',
      'left-pad@1.3.1 in node_modules/left-pad was installed as 1.3.1',
    ],
  },
  {
    when: 'a bundled package is installed with another integrity than package-lock.json locks',
    change: ({ installed }) => {
      installed.packages[WASM].integrity = 'sha512-tampered';
    },
    says: [
      '@fixture/wasm@2.0.0 in node_modules/@fixture/wasm was installed as 2.0.0 (sha512-tampered), but package-lock.json has 2.0.0',
    ],
  },
  {
    when: "npm's record of what it installed is missing",
    change: (shape) => {
      shape.installed = undefined;
    },
    says: ["node_modules/.package-lock.json is missing, so what is installed can't be checked"],
  },
  {
    when: 'a bundled package has no entry in package-lock.json',
    change: ({ lock, installed }) => {
      delete lock.packages[NESTED];
      delete installed.packages[NESTED];
    },
    says: [
      'left-pad@1.3.0 is bundled from node_modules/@fixture/wasm/node_modules/left-pad, which package-lock.json lacks',
    ],
  },
  {
    when: 'a bundled package has no integrity in package-lock.json',
    change: ({ lock }) => {
      delete lock.packages[WASM].integrity;
    },
    says: ['@fixture/wasm@2.0.0 has no resolved URL or no integrity in package-lock.json'],
  },
  {
    when: 'a bundled package names no license, even with a LICENSE file',
    change: ({ manifests }) => {
      delete manifests[WASM].license;
    },
    says: ['@fixture/wasm@2.0.0 names no license in its package.json'],
  },
];

for (const { when, change, says } of failures) {
  test(`the build of the bundled packages fails when ${when}, and says so`, async () => {
    await assert.rejects(publish(stage(change)), (error) => {
      for (const line of says) assert.ok(error.message.includes(line), error.message);
      return true;
    });
  });
}

test('the check fails when the published inventory and notices disagree, or the inventory differs from what the bundled packages and package-lock.json give, and names each disagreement', async () => {
  const staged = stage();
  await publish(staged);
  const notices = written(staged.dir, 'dist/THIRD-PARTY-NOTICES.txt');
  writeFileSync(
    join(staged.dir, 'dist/THIRD-PARTY-NOTICES.txt'),
    notices.replaceAll('left-pad@1.3.0 (MIT)', 'left-pad@1.3.0 (ISC)')
  );
  await assert.rejects(check(staged), (error) => {
    assert.ok(
      error.message.includes(
        'left-pad@1.3.0 (MIT) is in dist/vendor/inventory.json but not in dist/THIRD-PARTY-NOTICES.txt'
      ),
      error.message
    );
    assert.ok(
      error.message.includes(
        'left-pad@1.3.0 (ISC) is in dist/THIRD-PARTY-NOTICES.txt but not in dist/vendor/inventory.json'
      ),
      error.message
    );
    return true;
  });
  writeFileSync(join(staged.dir, 'dist/THIRD-PARTY-NOTICES.txt'), notices);
  const inventory = JSON.parse(written(staged.dir, 'dist/vendor/inventory.json'));
  inventory.packages[1].integrity = 'sha512-tampered';
  inventory.packages[1].files.pop();
  writeFileSync(join(staged.dir, 'dist/vendor/inventory.json'), JSON.stringify(inventory));
  await assert.rejects(check(staged), (error) => {
    assert.ok(
      error.message.includes(
        "dist/vendor/inventory.json doesn't list left-pad@1.3.0 as package-lock.json locks it, with the files that hold it"
      ),
      error.message
    );
    assert.ok(
      error.message.includes(
        "dist/vendor/inventory.json lists left-pad@1.3.0, which isn't bundled so"
      ),
      error.message
    );
    return true;
  });
});
