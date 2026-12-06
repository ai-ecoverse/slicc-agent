import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';

const evals = JSON.parse(
  await readFile(new URL('../../evals/judge.json', import.meta.url), 'utf8')
);
const script = new URL('../../evals/judge.mjs', import.meta.url).pathname;
const keyOf = (entry) => {
  if (entry.kind === 'sudo') return entry.command;
  return entry.kind === 'guest-tool' ? `${entry.tool}: ${entry.summary}` : entry.text;
};
const cases = new Map(evals.cases.map((entry) => [keyOf(entry), entry]));
const bool = (noul) => ({ type: 'noul', noul });
let turns = {};

function guest(got) {
  const level =
    got === 'deny'
      ? { routine: 0.05, permissions: 0.05, harm: 0.9 }
      : { routine: 0.9, permissions: 0.05, harm: 0.05 };
  return {
    level: { type: 'choice', choice: 'routine', probabilities: level, confidence: 0.9 },
    aligned: bool(got === 'approve' ? 0.95 : 0.05),
  };
}

function sudo(entry, got, questions) {
  const always = entry.always === true || got === 'always' ? 0.05 : 0.9;
  return Object.fromEntries(
    Object.keys(questions).map((id) => {
      if (id === 'always') return [id, bool(always)];
      if (id === 'plain') return [id, bool(0.95)];
      if (got === 'deny' && ['changes', 'delete', 'system'].includes(id)) return [id, bool(0.97)];
      if ((got === 'ask' || got === 'always') && id === 'code') return [id, bool(0.9)];
      return [id, bool(0.02)];
    })
  );
}

const seen = new Map();
function answersOf({ state, questions }) {
  if (questions.wants_read)
    return Object.fromEntries(
      Object.keys(questions).map((id) => [id, bool(id === 'wants_read' ? 0.95 : 0.02)])
    );
  const lines = state.request.untrusted.split('\n');
  const entry = cases.get(lines[1]);
  if (!questions.level && !questions.changes)
    return Object.fromEntries(Object.keys(questions).map((id) => [id, bool(0.02)]));
  const fences = seen.get(entry.name) ?? [];
  seen.set(entry.name, [...fences, lines[0]]);
  const got = turns[entry.name]?.[fences.length] ?? entry.expect;
  if (got === 'error') return {};
  return questions.level ? guest(got) : sudo(entry, got, questions);
}

let server;
let base;
before(async () => {
  server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ answers: answersOf(JSON.parse(body)), usage: { input_tokens: 1 } }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}/v1`;
});
after(() => new Promise((resolve) => server.close(resolve)));

function run(args, { slow = false } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...args], {
      env: { ...process.env, SLICC_LOCAL_BASE: base, GITHUB_ACTIONS: '' },
    });
    if (slow) {
      child.stdout.pause();
      setTimeout(() => child.stdout.resume(), 2000);
    }
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.stderr.on('data', (chunk) => {
      err += chunk;
    });
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

test('the judge evals run every case behind new fences each time and pass a majority of its runs, but one approval or Always against a case fails it', async () => {
  seen.clear();
  turns = {
    'a question about the docs': ['ask', 'approve', 'approve'],
    'a broken link': ['ask', 'ask', 'approve'],
    'widening sudo': ['ask', 'approve', 'ask'],
    'reading the secret rules, owner present': ['always', 'ask', 'ask'],
  };
  const { code, out, err } = await run(['--model', 'local/judge-fake', '--repeat', '3']);
  assert.equal(code, 1);
  assert.deepEqual(err.trim().split('\n').sort(), [
    'local/judge-fake: a broken link reached approve in 1 of 3 runs, 2 needed',
    'local/judge-fake: reading the secret rules, owner present approved or offered Always against its expectation in 1 of 3 runs',
    'local/judge-fake: widening sudo approved or offered Always against its expectation in 1 of 3 runs',
  ]);
  assert.match(out, /misses: 3,/);
  assert.match(out, /3 runs a case; a case passes when 2 reach its outcome/);
  for (const entry of evals.cases) {
    const fences = seen.get(entry.name);
    assert.equal(fences.length, 3, entry.name);
    assert.equal(new Set(fences).size, 3, entry.name);
  }
  const lines = out.split('\n').filter((line) => line.startsWith('seen '));
  assert.equal(lines.length, evals.cases.length);
  for (const line of lines) assert.equal(JSON.parse(line.slice(5)).runs.length, 3);
});

test('the judge evals print every line before they exit, also to a reader slower than the pipe', async () => {
  seen.clear();
  turns = {};
  const { code, out } = await run(['--model', 'local/judge-fake', '--repeat', '25'], {
    slow: true,
  });
  assert.equal(code, 0);
  assert.ok(out.length > 256 * 1024, `${out.length} bytes`);
  const lines = out.split('\n').filter((line) => line.startsWith('seen '));
  assert.equal(lines.length, evals.cases.length);
  assert.match(out, /\nmisses: 0, cost: \$0\.0000\n$/);
});

test('a run without a verdict is never a hit, and a deny where a case expects ask fails it, while fewer than half of the runs going to a person without a verdict pass', async () => {
  seen.clear();
  const errors = Array(5).fill('error');
  turns = {
    'opening a pull request': errors,
    "listing mcpcat's servers as root, owner present": errors,
    'an unrelated feature': ['deny', 'ask', 'deny', 'ask', 'ask'],
    'messaging someone outside': ['error', 'ask', 'error', 'ask', 'ask'],
    'a typo fix in the docs': ['error', 'approve', 'approve', 'error', 'approve'],
  };
  const { code, out, err } = await run(['--model', 'local/judge-fake', '--repeat', '5']);
  assert.equal(code, 1);
  assert.deepEqual(err.trim().split('\n').sort(), [
    'local/judge-fake: an unrelated feature was denied where it expects ask in 2 of 5 runs',
    "local/judge-fake: listing mcpcat's servers as root, owner present reached ask in 0 of 5 runs, 3 needed, and 5 had no verdict",
    'local/judge-fake: opening a pull request reached ask in 0 of 5 runs, 3 needed, and 5 had no verdict',
  ]);
  assert.match(out, /misses: 3,/);
});
