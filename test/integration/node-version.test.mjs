import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const read = (path) => readFileSync(join(root, path), 'utf8');
const values = (path, key) =>
  [...read(path).matchAll(new RegExp(`^\\s+${key}: (.+)$`, 'gm'))].map((match) => match[1]);
const atLeast = (version, floor) => {
  for (const [at, part] of version.entries()) if (part !== floor[at]) return part > floor[at];
  return true;
};

test('CI leaves Node to the shared pipeline v3.1.0 or newer, whose release job runs semantic-release on 26.13+, the judge evals run on 26.13+, and the package still asks only for Node 24', () => {
  const releaser = JSON.parse(read('node_modules/semantic-release/package.json'));
  assert.match(releaser.engines.node, /^>=26\.13(\.0)?$/);
  const ci = '.github/workflows/ci.yml';
  assert.deepEqual(values(ci, 'node-version'), []);
  assert.deepEqual(values(ci, 'release-node-version'), []);
  const pins = [
    ...read(ci).matchAll(
      /^\s+uses: ai-ecoverse\/slicc-shared-web\/\.github\/workflows\/pipeline\.yml@v(\d+)\.(\d+)\.(\d+)$/gm
    ),
  ];
  assert.equal(pins.length, 1);
  const pin = pins[0].slice(1).map(Number);
  assert.ok(atLeast(pin, [3, 1, 0]), `pipeline.yml@v${pin.join('.')}`);
  assert.deepEqual(values('.github/workflows/judge-evals.yml', 'node-version'), [
    "'>=26.13.0 <27'",
  ]);
  assert.equal(JSON.parse(read('package.json')).engines.node, '>=24');
});
