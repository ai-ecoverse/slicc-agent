import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'acorn';
import { isMain } from './main.mjs';

export const SUITES = 'test/integration';
const REGISTERS = new Set(['test', 'it', 'describe', 'suite']);
const MODES = new Set(['skip', 'only', 'todo']);
const SCOPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);

const called = ({ type, callee }) => {
  if (type !== 'CallExpression') return null;
  if (callee.type === 'Identifier') return callee.name;
  const mode =
    callee.type === 'MemberExpression' &&
    callee.object.type === 'Identifier' &&
    MODES.has(callee.property.name);
  return mode ? callee.object.name : null;
};

const registers = (node) => REGISTERS.has(called(node));

const awaits = (node) =>
  node.type === 'AwaitExpression' ||
  (node.type === 'ForOfStatement' && node.await) ||
  (node.type === 'VariableDeclaration' && node.kind === 'await using');

function holds(node, wanted) {
  if (SCOPES.has(node.type)) return false;
  if (wanted(node)) return true;
  return Object.values(node)
    .flat()
    .some((child) => typeof child?.type === 'string' && holds(child, wanted));
}

const named = (node, name) =>
  (node.type === 'Identifier' && node.name === name) ||
  (node.type === 'MemberExpression' && !node.computed && named(node.property, name));

const builds = (node) => node.type === 'NewExpression' && named(node.callee, 'RTCPeerConnection');

function found(node, wanted) {
  const below = Object.values(node)
    .flat()
    .filter((child) => typeof child?.type === 'string')
    .flatMap((child) => found(child, wanted));
  return wanted(node) ? [node, ...below] : below;
}

function late(body, file) {
  const first = body.findIndex((statement) => holds(statement, registers));
  if (first < 0) return [];
  const line = body[first].loc.start.line;
  return body
    .slice(first)
    .filter((statement) => holds(statement, awaits))
    .map(
      (statement) =>
        `${file}:${statement.loc.start.line}: a top-level await after the first test (line ${line}): node:test runs the root after() hooks once the tests registered so far end, so when the test model or --test-name-pattern skips them, the hooks close the browser before the tests below run; await above the first test`
    );
}

const peers = (program, file) =>
  found(program, builds).map(
    (node) =>
      `${file}:${node.loc.start.line}: a WebRTC peer built in the suite: Chrome 158 and 159 can apply an offer before the certificate it generates for a new peer, which fails with "Fingerprint provided but no identity available"; use the test page's loopback(), which builds each peer on a certificate made beforehand and waits until it is applied`
  );

export function check(source, file) {
  const program = parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  return [...late(program.body, file), ...peers(program, file)];
}

export function run(root) {
  const dir = join(root, SUITES);
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.test.mjs'))
    .sort();
  const problems = files.flatMap((name) =>
    check(readFileSync(join(dir, name), 'utf8'), `${SUITES}/${name}`)
  );
  return { count: files.length, problems };
}

export function report({ count, problems }, out = console) {
  for (const problem of problems) out.error(`check-suites: ${problem}`);
  if (problems.length) {
    out.log(`check-suites: FAIL ${problems.length} problem${problems.length === 1 ? '' : 's'}`);
    return 1;
  }
  out.log(
    `check-suites: PASS ${count} suites register every test before a top-level await and build every WebRTC peer through loopback()`
  );
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = report(run(process.cwd()));
