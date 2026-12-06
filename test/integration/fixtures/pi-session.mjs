import { readFileSync, writeFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { launch, staged } from '../chrome.mjs';

const durable = new URL(
  '../../../node_modules/@earendil-works/pi-durable/package.json',
  import.meta.url
);
const { version } = JSON.parse(readFileSync(durable, 'utf8'));
const FIXTURE = new URL(`./pi-${version}-session.sqlite.gz`, import.meta.url);

const chrome = await launch();
after(() => chrome.close());

test(`writes fixtures/pi-${version}-session.sqlite.gz, a session with its model call and tool call live`, async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const seen = await staged(page, 'the held session', async () => {
    await import('/dist-test/page.js');
    const run = (query) =>
      new Promise((resolve) => {
        const worker = new Worker(`/dist-test/upgrade-worker.js?${query}`, { type: 'module' });
        worker.onmessage = ({ data }) => {
          worker.terminate();
          resolve(data);
        };
      });
    const directory = `directory=/pi-session-${Date.now()}`;
    stage('hold a run until its tool call runs');
    const held = await run(`mode=hold&${directory}`);
    if (!held.holding) return held;
    stage('export the database');
    return run(`mode=read&export&${directory}`);
  });
  if (!seen.bytes) throw new Error(seen.error ?? JSON.stringify(seen));
  writeFileSync(FIXTURE, gzipSync(Uint8Array.from(seen.bytes), { level: 9 }));
  console.log(`wrote ${FIXTURE.pathname}: ${JSON.stringify(seen.tasks)}`);
});
