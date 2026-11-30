import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const read = (path) => readFileSync(join(root, path), 'utf8');
const versions = (path) =>
  [...read(path).matchAll(/^\s+node-version: (.+)$/gm)].map((match) => match[1]);

test('CI and the judge evals run on a Node that semantic-release accepts, while the package still asks only for Node 24', () => {
  const releaser = JSON.parse(read('node_modules/semantic-release/package.json'));
  assert.match(releaser.engines.node, /^>=26\.13(\.0)?$/);
  assert.deepEqual(versions('.github/workflows/ci.yml'), ["'>=26.13.0 <27'"]);
  assert.deepEqual(versions('.github/workflows/judge-evals.yml'), ["'>=26.13.0 <27'"]);
  assert.equal(JSON.parse(read('package.json')).engines.node, '>=24');
});
