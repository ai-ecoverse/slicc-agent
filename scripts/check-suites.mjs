import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'acorn';
import { isMain } from './main.mjs';

export const SUITES = 'test/integration';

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

export function check(source, file) {
  const program = parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  return found(program, builds).map(
    (node) =>
      `${file}:${node.loc.start.line}: a WebRTC peer built in the suite: Chrome 158 and 159 can apply an offer before the certificate it generates for a new peer, which fails with "Fingerprint provided but no identity available"; use the test page's loopback(), which builds each peer on a certificate made beforehand and waits until it is applied`
  );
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
  out.log(`check-suites: PASS ${count} suites build every WebRTC peer through loopback()`);
  return 0;
}

if (isMain(import.meta.url)) process.exitCode = report(run(process.cwd()));
