import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

async function run(page, script) {
  await page.goto('/');
  return staged(
    page,
    'the previews',
    async ({ script }) => {
      await import('/dist-test/page.js');
      stage('the kernel');
      const { bootKernel } = await import('/kernel.js');
      const kernel = await bootKernel();
      stage('the agent');
      let worker;
      const owner = await startAgent({
        worker: () => {
          worker = new Worker('/dist-test/main-worker.js?previews', { type: 'module' });
          return worker;
        },
        kernel: { connect: () => kernel.connect() },
      });
      const connection = await owner.connect();
      const model = createAgentModel(connection, { storage: localStorage });
      await model.agent.ready();
      const api = {
        connection,
        model,
        stage,
        viewer: () => owner.connect({ readOnly: true }),
        preview: (url) => model.previews.preview(url),
        wire: () =>
          new Promise((resolve) => {
            const channel = new MessageChannel();
            channel.port1.onmessage = ({ data }) => resolve(data);
            worker.postMessage({ wire: channel.port2 }, [channel.port2]);
          }),
      };
      try {
        return await new Function('api', `return (async () => { ${script} })()`)(api);
      } finally {
        await owner.release();
      }
    },
    { script }
  );
}

const png = /^data:image\/png;base64,iVBORw0KGgo/;

test('the owner gets an OpenGraph card with the image and icon fetched as data URLs, read from the head only', async (t) => {
  const page = await chrome.page(t);
  const seen = await run(
    page,
    `
    return {
      port: !!api.model.previews && api.connection.previews,
      card: await api.preview('https://harbor-notes.dev/forecast?utm_source=chat#today'),
    };
  `
  );
  assert.equal(seen.port, true);
  const { image, favicon, ...rest } = seen.card;
  assert.deepEqual(rest, {
    url: 'https://harbor-notes.dev/forecast?utm_source=chat',
    title: 'Tide windows & ferries',
    description: 'Seven days of tide windows for every harbor.',
    site: 'Harbor Notes',
    kind: 'page',
    large: true,
    published: '2026-10-04T07:30:00.000Z',
  });
  assert.match(image.src, png);
  assert.deepEqual([image.width, image.height], [1, 1]);
  assert.match(favicon, png);
  assert.deepEqual(page.errors, []);
});

test('titles, charsets, files, packages, oEmbed, sign-in walls, private hosts and failures', async (t) => {
  const page = await chrome.page(t);
  const seen = await run(
    page,
    `
    const p = (url) => api.preview(url);
    return {
      plain: await p('https://harbor-notes.dev/plain'),
      pdf: await p('https://harbor-notes.dev/report.pdf'),
      npm: await p('https://www.npmjs.com/package/tide-table'),
      video: await p('https://www.youtube.com/watch?v=abc'),
      walled: await p('https://harbor-notes.dev/private'),
      missing: await p('https://harbor-notes.dev/teapot'),
      busy: await p('https://harbor-notes.dev/busy'),
      lan: await p('http://192.168.1.10/router'),
      local: await p('http://localhost:5173/'),
      secret: await p('https://harbor-notes.dev/forecast?token=abc'),
      encoded: await p('https://harbor-notes.dev/%6Cogin'),
      first: (await p('https://harbor-notes.dev/counter')).title,
      again: (await p('https://harbor-notes.dev/counter/')).title,
    };
  `
  );
  const strip = ({ favicon, image, ...rest }) => ({
    ...rest,
    ...(favicon ? { favicon: png.test(favicon) } : {}),
    ...(image ? { image: png.test(image.src) } : {}),
  });
  assert.deepEqual(strip(seen.plain), {
    url: 'https://harbor-notes.dev/plain',
    title: 'Café notes',
    description: 'Opening hours.',
    kind: 'page',
    large: false,
    favicon: true,
  });
  assert.deepEqual(strip(seen.pdf), {
    url: 'https://harbor-notes.dev/report.pdf',
    title: 'report.pdf',
    kind: 'file',
    large: false,
    size: 2431118,
    mediaType: 'application/pdf',
    favicon: true,
  });
  assert.deepEqual(strip(seen.npm), {
    url: 'https://www.npmjs.com/package/tide-table',
    title: 'tide-table',
    description: 'Harmonic tides.',
    site: 'npm',
    kind: 'package',
    author: 'Mara Quill',
    detail: 'v3.2.0',
    favicon: true,
  });
  assert.deepEqual(strip(seen.video), {
    url: 'https://www.youtube.com/watch?v=abc',
    title: 'Fog over the harbor',
    site: 'YouTube',
    author: 'Harbor Notes',
    kind: 'video',
    large: true,
    image: true,
    favicon: true,
  });
  for (const name of ['walled', 'missing', 'busy', 'lan', 'local', 'secret', 'encoded'])
    assert.equal(seen[name], null, name);
  assert.deepEqual([seen.first, seen.again], ['Hit 1', 'Hit 1']);
  assert.deepEqual(page.errors, []);
});

test('redirects are followed one checked hop at a time, never into a private address, and a hostile head parses at once', async (t) => {
  const page = await chrome.page(t);
  const seen = await run(
    page,
    `
    const moved = await api.preview('https://harbor-notes.dev/moved');
    const inward = await api.preview('https://harbor-notes.dev/inward');
    const started = performance.now();
    const hostile = await api.preview('https://harbor-notes.dev/hostile');
    const ms = performance.now() - started;
    const wire = await api.wire();
    return {
      moved: [moved.url, moved.title],
      inward,
      hostile: hostile.title,
      ms,
      asked: wire.filter((url) => url.includes('harbor-notes.dev/') || url.includes('127.0.0.1')),
    };
  `
  );
  assert.deepEqual(seen.moved, ['https://harbor-notes.dev/forecast', 'Tide windows & ferries']);
  assert.equal(seen.inward, null);
  assert.equal(seen.hostile, 'Hostile');
  assert.ok(seen.ms < 3000, `${seen.ms} ms`);
  assert.deepEqual(
    seen.asked.filter((url) => !/\.(png|ico)$/.test(url)),
    [
      'https://harbor-notes.dev/moved',
      'https://harbor-notes.dev/forecast',
      'https://harbor-notes.dev/inward',
      'https://harbor-notes.dev/hostile',
    ]
  );
  assert.deepEqual(page.errors, []);
});

test('a watch-only connection is offered no previews, and its control refuses them', async (t) => {
  const page = await chrome.page(t);
  const seen = await run(
    page,
    `
    const viewer = await api.viewer();
    const model = createAgentModel(viewer, {});
    const refused = await viewer.control
      .preview('https://harbor-notes.dev/forecast', BACKGROUND_CONTEXT)
      .then(() => 'answered', (error) => error.message);
    await viewer.close();
    return { offered: viewer.previews, port: 'previews' in model, refused };
  `
  );
  assert.equal(seen.offered, false);
  assert.equal(seen.port, false);
  assert.notEqual(seen.refused, 'answered');
  assert.deepEqual(page.errors, []);
});
