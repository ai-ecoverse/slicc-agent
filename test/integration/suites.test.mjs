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

const shared = (cwd) =>
  spawnSync(
    process.execPath,
    [join(root, 'node_modules/@ai-ecoverse/slicc-shared-web/bin/slicc-lint-suites.mjs')],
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

test('slicc-lint-suites and lint:suites pass on every integration suite here: none awaits at the top level after its first test, so no root after() closes its browser before a later test, and none builds a WebRTC peer of its own', () => {
  const awaits = shared(root);
  assert.equal(awaits.status, 0, awaits.stdout + awaits.stderr);
  assert.match(
    awaits.stdout,
    /^slicc-lint-suites: PASS \d+ suites register every test before a top-level await$/m
  );
  const run = gate(root);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(
    run.stdout,
    /^check-suites: PASS \d+ suites build every WebRTC peer through loopback\(\)$/m
  );
});

test('slicc-lint-suites names the file and line of each top-level await after a suite first registers a test, and fails, while lint:suites leaves awaits to it', () => {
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
  const run = shared(cwd);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stderr, /^slicc-lint-suites: FAIL 2 problems$/m);
  const named = run.stderr.match(/^slicc-lint-suites: \S+:\d+:/gm);
  assert.deepEqual(named, [
    'slicc-lint-suites: test/integration/late.test.mjs:7:',
    'slicc-lint-suites: test/integration/late.test.mjs:9:',
  ]);
  assert.match(run.stderr, /after the first test \(line 4\)/);
  const local = gate(cwd);
  assert.equal(local.status, 0, local.stdout + local.stderr);
  assert.match(
    local.stdout,
    /^check-suites: PASS 2 suites build every WebRTC peer through loopback\(\)$/m
  );
});

test('lint:suites names the file and line of each WebRTC peer a suite builds itself, in a page function or at the top, and fails', () => {
  const cwd = suites({
    'own.test.mjs': [
      "import { test } from 'node:test';",
      'const top = new RTCPeerConnection();',
      "test('one', async () => {",
      '  await page(async () => {',
      '    const a = new globalThis.RTCPeerConnection({});',
      '    const b = new RTCPeerConnection(new RTCPeerConnection().getConfiguration());',
      '    return [a, b, top];',
      '  });',
      '});',
      '',
    ].join('\n'),
    'shared.test.mjs': [
      "import { test } from 'node:test';",
      "test('one', async () => {",
      '  await page(async () => {',
      '    const { near, far } = await loopback();',
      "    const certificate = await RTCPeerConnection.generateCertificate({ name: 'ECDSA', namedCurve: 'P-256' });",
      '    return [near, far, certificate, new RTCSessionDescription(), new RTCPeerConnectionIceEvent()];',
      '  });',
      '});',
      '',
    ].join('\n'),
  });
  const run = gate(cwd);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(run.stdout, /^check-suites: FAIL 4 problems$/m);
  const named = run.stderr.match(/^check-suites: \S+:\d+:/gm);
  assert.deepEqual(named, [
    'check-suites: test/integration/own.test.mjs:2:',
    'check-suites: test/integration/own.test.mjs:5:',
    'check-suites: test/integration/own.test.mjs:6:',
    'check-suites: test/integration/own.test.mjs:6:',
  ]);
  assert.match(run.stderr, /Fingerprint provided but no identity available/);
  assert.match(run.stderr, /loopback\(\)/);
});
