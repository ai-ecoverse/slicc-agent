import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';
import { FIXTURE, files, profile } from './fixtures/slicc6-profile.mjs';

const chrome = await launch();
after(() => chrome.close());

const MiB = 1024 * 1024;
const IMPORTS = '/var/lib/slicc/agent/imports';

const helpers = () => {
  const { createWritable } = FileSystemFileHandle.prototype;
  window.streams = [];
  new BroadcastChannel('streams').onmessage = ({ data }) => window.streams.push(data);
  FileSystemFileHandle.prototype.createWritable = function (...options) {
    window.streams.push(`page: ${this.name}`);
    return createWritable.apply(this, options);
  };
  window.folder = async (path) => {
    let dir = await navigator.storage.getDirectory();
    for (const part of path.split('/').filter(Boolean)) dir = await dir.getDirectoryHandle(part);
    return dir;
  };
  window.names = async (path) => Array.fromAsync((await window.folder(path)).keys());
  window.digest = async (data) =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', data)).toHex();
  window.start = async () => {
    await import('/dist-test/page.js');
    stage('the kernel');
    const { bootKernel } = await import('/kernel.js');
    const kernel = await bootKernel();
    window.streams.length = 0;
    window.sh = (command) => kernel.run(['bash', '-c', command]);
    stage('the agent');
    const owner = await startTracked({
      worker: () =>
        new Worker('/count-streams-main-worker.js?default-storage&answer=Got it.', {
          type: 'module',
        }),
      kernel: {
        connect: (options) => kernel.connect(options?.user ? { user: options.user } : undefined),
        users: kernel.users,
      },
    });
    window.connection = await owner.connect();
    window.sent = [];
    const control = new Proxy(window.connection.control, {
      get: (target, name) => {
        if (name !== 'importProfile') return target[name].bind(target);
        return async (request, context) => {
          const dir = await window.folder('/var/lib/slicc/agent/imports');
          const handle = await dir.getFileHandle(`upload-${request.upload}.zip`);
          window.sent.push(await window.digest(await (await handle.getFile()).arrayBuffer()));
          return target.importProfile(request, context);
        };
      },
    });
    const connection = Object.create(window.connection, { control: { value: control } });
    window.agent = createAgentModel(connection, { storage: localStorage }).agent;
    await window.agent.ready();
    window.staging = `/.slicc/attachments/${connection.serverId}`;
  };
  window.attach = (body, name = 'big.bin') =>
    window.agent.send('cone', {
      text: 'Keep it.',
      attachments: [
        {
          id: name,
          name,
          kind: 'file',
          mimeType: 'application/octet-stream',
          size: body.size,
          url: URL.createObjectURL(body),
        },
      ],
    });
  window.pattern = (size) => {
    const bytes = new Uint8Array(size);
    for (let at = 0; at < size; at++) bytes[at] = (at * 31 + (at >> 13)) % 251;
    return bytes;
  };
};

async function booted(t, before) {
  const page = await chrome.page(t);
  await page.init(helpers);
  if (before) await page.init(before);
  await page.goto('/');
  await staged(page, 'the agent', () => window.start());
  return page;
}

const sendBig = async (size) => {
  const bytes = window.pattern(size);
  await window.attach(new Blob([bytes]));
  const path = (await window.sh('ls /home/uploads/big.bin /home/*/uploads/big.bin')).stdout.trim();
  const at = path.lastIndexOf('/');
  const saved = await (await window.folder(path.slice(0, at))).getFileHandle(path.slice(at + 1));
  return {
    same:
      (await window.digest(await (await saved.getFile()).arrayBuffer())) ===
      (await window.digest(bytes)),
    left: await window.names(window.staging),
    streams: window.streams,
  };
};

test('a large attachment, a SLICC 6 import and the start of the agent call createWritable for no file, in the page or in the agent worker, and the bytes arrive whole', async (t) => {
  const page = await booted(t);
  const attached = await staged(page, 'an attachment', sendBig, 21 * MiB + 7);
  assert.deepEqual(attached, { same: true, left: [], streams: [] });
  const contents = { ...files(), 'files/home-user/big.bin': Buffer.alloc(9 * MiB, 'slicc 6 ') };
  const zip = Buffer.from(profile({ contents })).toString('base64');
  const imported = await staged(
    page,
    'the import',
    async (zip) => {
      const blob = new Blob([Uint8Array.fromBase64(zip)]);
      await window.agent.importProfile(blob, { preview: true });
      const { cones } = await window.agent.importProfile(blob, { preview: false });
      const digest = await window.digest(await blob.arrayBuffer());
      return {
        cones: cones.length,
        whole: window.sent.map((sent) => sent === digest),
        left: await window.names('/var/lib/slicc/agent/imports'),
        streams: window.streams,
      };
    },
    zip
  );
  assert.deepEqual(imported, { cones: 3, whole: [true, true], left: [], streams: [] });
});

test('an attachment and an import still arrive whole when the page can start no worker for its files', async (t) => {
  const page = await booted(t, () => {
    const { Worker } = window;
    window.Worker = class extends Worker {
      constructor(url, options) {
        super(options?.name === 'slicc-agent-write' ? '/missing-worker.js' : url, options);
      }
    };
  });
  const { same, left } = await staged(page, 'an attachment', sendBig, 9 * MiB);
  assert.deepEqual({ same, left }, { same: true, left: [] });
  const zip = (await readFile(FIXTURE)).toString('base64');
  const cones = await staged(
    page,
    'the import',
    async (zip) =>
      (
        await window.agent.importProfile(new Blob([Uint8Array.fromBase64(zip)]), {
          preview: false,
        })
      ).cones.length,
    zip
  );
  assert.equal(cones, 3);
});

test('an attachment or an import that fills the storage is refused with the browser’s words and leaves no file behind', async (t) => {
  const page = await booted(t);
  const origin = new URL(chrome.url).origin;
  const { usage } = await page.send('Storage.getUsageAndQuota', { origin });
  await page.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: usage + 30 * MiB });
  const seen = await staged(page, 'the refusals', async () => {
    const body = new Blob([window.pattern(60 * 1024 * 1024)]);
    const refusal = (sending) =>
      sending.then(
        () => 'resolved',
        ({ name, message }) => `${name}: ${message}`
      );
    return {
      attachment: await refusal(window.attach(body)),
      staged: await window.names(window.staging),
      imported: await refusal(window.agent.importProfile(body, { preview: true })),
      imports: await window.names('/var/lib/slicc/agent/imports'),
      sent: window.sent,
    };
  });
  const full =
    'QuotaExceededError: The operation failed because it would cause the application to exceed its storage quota.';
  assert.deepEqual(seen, { attachment: full, staged: [], imported: full, imports: [], sent: [] });
});

test('an import file that a closed tab left behind is removed by the next import once it is an hour old, and a newer one stays', async (t) => {
  const page = await booted(t);
  const zip = (await readFile(FIXTURE)).toString('base64');
  const left = await staged(
    page,
    'the next import',
    async ([dir, zip]) => {
      const [old, fresh] = [crypto.randomUUID(), crypto.randomUUID()];
      await window.sh(
        `echo half > ${dir}/upload-${old}.zip; echo half > ${dir}/upload-${fresh}.zip; touch -d '2 hours ago' ${dir}/upload-${old}.zip`
      );
      const before = (await window.names(dir)).length;
      await window.agent.importProfile(new Blob([Uint8Array.fromBase64(zip)]), { preview: true });
      return { before, fresh: (await window.names(dir)).join() === `upload-${fresh}.zip` };
    },
    [IMPORTS, zip]
  );
  assert.deepEqual(left, { before: 2, fresh: true });
});

const open = (query) =>
  new Promise((resolve) => {
    const worker = new Worker(`/cut-profile-worker.js?${query}`, { type: 'module' });
    const writes = [];
    worker.onmessage = async ({ data }) => {
      if (data.opened || data.streamed) return void writes.push(data);
      worker.terminate();
      const slicc = await window.folder('/.slicc');
      const file = await (await slicc.getFileHandle('cut-profile.json')).getFile();
      resolve({
        cut: data.cut === true,
        error: data.error ?? null,
        writes: writes.length,
        streamed: writes.filter((write) => write.streamed).length,
        marker: await file.text(),
        names: (await window.names('/.slicc')).filter((name) => name.startsWith('cut-profile')),
      });
    };
  });

test('the profile keeps a newer version’s higher numbers when a start ends in the middle of its write, the next start clears what that left, and a start that changes nothing writes nothing', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const kept = '{"durableSchema":4,"profile":2,"agent":"11.0.0"}\n';
  await page.evaluate(async (kept) => {
    const root = await navigator.storage.getDirectory();
    const slicc = await root.getDirectoryHandle('.slicc', { create: true });
    const file = await slicc.getFileHandle('cut-profile.json', { create: true });
    const writable = await file.createWritable();
    await writable.write(kept);
    await writable.close();
  }, kept);
  const query = 'directory=/.slicc/cut&agent=10.1.0';
  for (const cut of ['write', 'move']) {
    const seen = await page.evaluate(open, `${query}&cut=${cut}`);
    assert.equal(seen.cut, true, cut);
    assert.equal(seen.marker, kept, cut);
  }
  const next = '{"durableSchema":4,"profile":2,"agent":"10.1.0"}\n';
  const whole = { cut: false, error: null, streamed: 0, marker: next };
  const names = ['cut-profile.json'];
  assert.deepEqual(await page.evaluate(open, query), { ...whole, writes: 1, names });
  assert.deepEqual(await page.evaluate(open, query), { ...whole, writes: 0, names });
  await page.evaluate(open, `${query.replace('10.1.0', '10.2.0')}&cut=write`);
  assert.deepEqual(await page.evaluate(open, query), { ...whole, writes: 0, names });
});
