import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const scratch = mkdtempSync(join(tmpdir(), 'suites-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

const gate = (cwd) =>
  spawnSync(
    process.execPath,
    [join(root, 'scripts/verdict.mjs'), 'check-suites', join(root, 'scripts/check-suites.mjs')],
    { cwd, encoding: 'utf8' }
  );

const suites = (files) => {
  const dir = mkdtempSync(join(scratch, 'tree-'));
  mkdirSync(join(dir, 'test/integration'), { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    writeFileSync(join(dir, 'test/integration', name), body);
  }
  return dir;
};

test('lint:suites passes on every integration suite here: none awaits at the top level after its first test, so no root after() closes its browser before a later test', () => {
  const run = gate(root);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(
    run.stdout,
    /^check-suites: PASS \d+ suites register every test before a top-level await$/m
  );
});

test('lint:suites names the file and line of each top-level await after a suite first registers a test, and fails', () => {
  const cwd = suites({
    'late.test.mjs': [
      "import { after, test } from 'node:test';",
      'const chrome = await Promise.resolve({ close() {} });',
      'after(() => chrome.close());',
      "test.skip('one', async () => {",
      '  await Promise.resolve();',
      '});',
      'const files = await Promise.resolve([]);',
      "test('two', () => files);",
      'for await (const name of []) test(name, () => {});',
      '',
    ].join('\n'),
    'early.test.mjs': [
      "import { after, test } from 'node:test';",
      'const chrome = await Promise.resolve({ close() {} });',
      'after(() => chrome.close());',
      'const read = async () => await Promise.resolve(1);',
      "test('one', async () => {",
      '  await read();',
      '});',
      "test('two', () => {});",
      '',
    ].join('\n'),
    'notes.md': 'await nothing',
  });
  const run = gate(cwd);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /^check-suites: FAIL 2 problems$/m);
  const named = run.stderr.match(/^check-suites: \S+:\d+:/gm);
  assert.deepEqual(named, [
    'check-suites: test/integration/late.test.mjs:7:',
    'check-suites: test/integration/late.test.mjs:9:',
  ]);
  assert.match(run.stderr, /after the first test \(line 4\)/);
});
