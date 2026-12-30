import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const start = (query) =>
  new Promise((resolve) => {
    const worker = new Worker(`/dist-test/storage-worker.js?${query}`, { type: 'module' });
    worker.onmessage = ({ data }) => {
      if (data.made !== undefined) {
        globalThis.waiting = `${data.made} cones`;
        return;
      }
      worker.terminate();
      resolve(data);
    };
  });

test('keeps a conversation in OPFS across workers', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const first = await page.evaluate(start, 'directory=/.slicc/test-a&prompt=Hi&answer=Hello.');
  assert.equal(first.error, undefined);
  assert.equal(first.answer, 'Hello.');
  const second = await page.evaluate(start, 'directory=/.slicc/test-a');
  assert.deepEqual(second.kinds, first.kinds);
  assert.ok(second.kinds.includes('pi.user'));
  assert.ok(second.kinds.includes('pi.assistant'));
});

test('stores the pool where it is told', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  await page.evaluate(start, 'directory=/.slicc/test-b&prompt=Hi&answer=Hello.');
  const names = await page.evaluate(async () => {
    let dir = await navigator.storage.getDirectory();
    for (const part of ['.slicc', 'test-b']) dir = await dir.getDirectoryHandle(part);
    const found = [];
    for await (const name of dir.keys()) found.push(name);
    return found;
  });
  assert.ok(names.length > 0);
});

test('waits for a worker that holds the pool instead of wiping it', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const holder = new Worker(
      '/dist-test/storage-worker.js?directory=/.slicc/test-c&prompt=Hi&answer=Hello.&hold',
      {
        type: 'module',
      }
    );
    await new Promise((resolve) => {
      holder.onmessage = resolve;
    });
    const waiter = new Worker('/dist-test/storage-worker.js?directory=/.slicc/test-c', {
      type: 'module',
    });
    let early = false;
    const reply = new Promise((resolve) => {
      waiter.onmessage = ({ data }) => resolve(data);
    });
    const timer = setTimeout(() => {
      early = true;
    }, 500);
    const raced = await Promise.race([
      reply,
      new Promise((resolve) => setTimeout(() => resolve(null), 400)),
    ]);
    clearTimeout(timer);
    holder.terminate();
    const data = await reply;
    waiter.terminate();
    return { waited: raced === null && !early, data };
  });
  assert.equal(result.waited, true);
  assert.equal(result.data.error, undefined);
  assert.ok(result.data.kinds.includes('pi.assistant'));
});

test('keeps two directories apart in one worker', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const data = await page.evaluate(
    start,
    'directory=/.slicc/test-d&prompt=Hi&answer=Hello.&second=/.slicc/test-e'
  );
  assert.equal(data.error, undefined);
  assert.ok(data.first.kinds.includes('pi.assistant'));
  assert.ok(!data.second.kinds.includes('pi.assistant'));
});

const profile = (path) =>
  navigator.storage
    .getDirectory()
    .then(async (root) => {
      const parts = path.split('/').filter(Boolean);
      let dir = root;
      for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part);
      return (await dir.getFileHandle(parts.at(-1))).getFile();
    })
    .then((file) => file.text())
    .then(JSON.parse, () => null);

test('the booted agent leaves its pi durable schema, its profile number 1 and its version next to the session database', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const seen = await staged(
    page,
    'the profile marker',
    async (read) => {
      await import('/dist-test/page.js');
      stage('the kernel');
      const { bootKernel } = await import('/kernel.js');
      const kernel = await bootKernel();
      stage('the agent');
      const owner = await startAgent({
        worker: () =>
          new Worker('/dist-test/main-worker.js?default-storage&version=9.9.9&answer=Hi.', {
            type: 'module',
          }),
        kernel: { connect: () => kernel.connect() },
      });
      const connection = await owner.connect();
      const answer = await connection.prompt('Hello.');
      const marker = await new Function(`return (${read})`)()('/.slicc/agent-profile.json');
      await owner.release();
      return { answer, marker };
    },
    profile.toString()
  );
  assert.equal(seen.answer, 'Hi.');
  assert.deepEqual(seen.marker, { durableSchema: 3, profile: 1, agent: '9.9.9' });
});

test('a later open keeps a higher durableSchema and profile someone else recorded, and names its own version', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const marker = await page.evaluate(async (read) => {
    const root = await navigator.storage.getDirectory();
    const slicc = await root.getDirectoryHandle('.slicc', { create: true });
    const file = await slicc.getFileHandle('test-f-profile.json', { create: true });
    const writable = await file.createWritable();
    await writable.write('{"durableSchema":4,"profile":2,"agent":"11.0.0"}');
    await writable.close();
    const data = await new Promise((resolve) => {
      const worker = new Worker(
        '/dist-test/storage-worker.js?directory=/.slicc/test-f&prompt=Hi&answer=Hello.&agent=10.1.0',
        { type: 'module' }
      );
      worker.onmessage = (event) => {
        worker.terminate();
        resolve(event.data);
      };
    });
    return {
      data,
      marker: await new Function(`return (${read})`)()('/.slicc/test-f-profile.json'),
    };
  }, profile.toString());
  assert.equal(marker.data.error, undefined);
  assert.deepEqual(marker.marker, { durableSchema: 4, profile: 2, agent: '10.1.0' });
});

test('an open of a profile an agent before 10 marked, with no profile number, records profile 1', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const marker = await page.evaluate(async (read) => {
    const root = await navigator.storage.getDirectory();
    const slicc = await root.getDirectoryHandle('.slicc', { create: true });
    const file = await slicc.getFileHandle('test-h-profile.json', { create: true });
    const writable = await file.createWritable();
    await writable.write('{"durableSchema":3,"agent":"9.0.0"}\n');
    await writable.close();
    const data = await new Promise((resolve) => {
      const worker = new Worker(
        '/dist-test/storage-worker.js?directory=/.slicc/test-h&prompt=Hi&answer=Hello.&agent=10.0.0',
        { type: 'module' }
      );
      worker.onmessage = (event) => {
        worker.terminate();
        resolve(event.data);
      };
    });
    return {
      data,
      marker: await new Function(`return (${read})`)()('/.slicc/test-h-profile.json'),
    };
  }, profile.toString());
  assert.equal(marker.data.error, undefined);
  assert.equal(marker.data.answer, 'Hello.');
  assert.deepEqual(marker.marker, { durableSchema: 3, profile: 1, agent: '10.0.0' });
});

test('a pool that agent 10 used, whose marker is gone, gets a marker with profile 1 again when it reopens, and keeps its conversation', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const first = await page.evaluate(
    start,
    'directory=/.slicc/test-i&prompt=Hi&answer=Hello.&agent=10.0.0'
  );
  assert.equal(first.error, undefined);
  const seen = await page.evaluate(
    async ({ read, query }) => {
      const slicc = await (await navigator.storage.getDirectory()).getDirectoryHandle('.slicc');
      await slicc.removeEntry('test-i-profile.json');
      const gone = await new Function(`return (${read})`)()('/.slicc/test-i-profile.json');
      const data = await new Promise((resolve) => {
        const worker = new Worker(`/dist-test/storage-worker.js?${query}`, { type: 'module' });
        worker.onmessage = (event) => {
          worker.terminate();
          resolve(event.data);
        };
      });
      return {
        gone,
        data,
        marker: await new Function(`return (${read})`)()('/.slicc/test-i-profile.json'),
      };
    },
    { read: profile.toString(), query: 'directory=/.slicc/test-i&agent=10.0.1' }
  );
  assert.equal(seen.gone, null);
  assert.equal(seen.data.error, undefined);
  assert.deepEqual(seen.data.kinds, first.kinds);
  assert.deepEqual(seen.marker, { durableSchema: 3, profile: 1, agent: '10.0.1' });
});

test('a session document changed well over a hundred times reads the same after the worker restarts', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const first = await staged(
    page,
    'creating 150 cones',
    start,
    'directory=/.slicc/test-g&cones=150'
  );
  assert.equal(first.error, undefined);
  assert.equal(first.cones.length, 151);
  const second = await page.evaluate(start, 'directory=/.slicc/test-g');
  assert.equal(second.error, undefined);
  assert.deepEqual(second.cones, first.cones);
});

for (const [how, when] of [
  ['close', 'the browser closes its files'],
  ['end', 'its worker ends'],
])
  test(`a save cut off between two pages because ${when} is undone at the next start: everything saved before is there, the database is sound and the chat goes on`, async (t) => {
    const page = await chrome.page(t);
    await page.goto('/');
    const directory = `directory=/.slicc/test-cut-${how}`;
    const first = await page.evaluate(start, `${directory}&prompt=Hi&answer=Hello.`);
    assert.deepEqual(first.said, ['Hi', 'Hello.']);
    const cut = await page.evaluate(start, `${directory}&answer=Lost.&cut=page&how=${how}`);
    assert.deepEqual(cut, how === 'close' ? { said: first.said, saved: false } : { stopped: true });
    const next = await page.evaluate(start, `${directory}&prompt=Still%20there%3F&answer=Yes.`);
    assert.equal(next.error, undefined);
    assert.deepEqual(next.said, ['Hi', 'Hello.', 'Still there?', 'Yes.']);
    assert.deepEqual(next.integrity, ['ok']);
  });

for (const [cut, when] of [
  ['header', "the browser closes the pool's files"],
  ['short', "the browser reads nothing of the database's header"],
])
  test(`an opening that fails because ${when} deletes nothing and lets go of its lock, and the next start finds the conversation`, async (t) => {
    const page = await chrome.page(t);
    await page.goto('/');
    const directory = `directory=/.slicc/test-open-${cut}`;
    const first = await page.evaluate(start, `${directory}&prompt=Hi&answer=Hello.`);
    assert.equal(first.error, undefined);
    const failed = await page.evaluate(start, `${directory}&cut=${cut}&how=close`);
    assert.ok(failed.error, 'the opening fails');
    assert.deepEqual(failed.held, []);
    const next = await page.evaluate(start, directory);
    assert.equal(next.error, undefined);
    assert.deepEqual(next.said, ['Hi', 'Hello.']);
    assert.deepEqual(next.integrity, ['ok']);
  });

test('a first start whose worker ends while it makes its files leaves nothing that stops the next start', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const directory = 'directory=/.slicc/test-making';
  const cut = await page.evaluate(start, `${directory}&cut=making&how=end`);
  assert.deepEqual(cut, { stopped: true });
  const next = await page.evaluate(start, `${directory}&prompt=Hi&answer=Hello.`);
  assert.equal(next.error, undefined);
  assert.deepEqual(next.said, ['Hi', 'Hello.']);
});

test('a database whose index points at a row that is gone is repaired when SQLite trips over it, also after the first repair was cut off: the conversation is complete and goes on', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const directory = 'directory=/.slicc/test-stale';
  const first = await page.evaluate(start, `${directory}&prompt=Hi&answer=Hello.&stale=gone`);
  assert.equal(first.error, undefined);
  assert.deepEqual(first.said, ['Hi', 'Hello.']);
  const cut = await page.evaluate(start, `${directory}&cut=start&how=end`);
  assert.deepEqual(cut, { stopped: true });
  const next = await page.evaluate(start, `${directory}&prompt=Still%20there%3F&answer=Yes.`);
  assert.equal(next.error, undefined);
  assert.deepEqual(next.said, ['Hi', 'Hello.', 'Still there?', 'Yes.']);
  assert.deepEqual(next.integrity, ['ok']);
});

test('when SQLite trips over a damaged index while it saves, the save is made again after the repair and everything is stored exactly once', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const directory = 'directory=/.slicc/test-stale-save';
  const plain = await page.evaluate(start, `${directory}-not&prompt=Hi&answer=Hello.`);
  const repaired = await page.evaluate(start, `${directory}&prompt=Hi&answer=Hello.&stale=running`);
  assert.equal(repaired.error, undefined);
  assert.equal(repaired.forgotten.length, 1, 'the model is asked once');
  assert.ok(repaired.forgotten[0] > 0, 'the index misses a task that the save changes');
  assert.deepEqual(repaired.said, ['Hi', 'Hello.']);
  assert.deepEqual(repaired.kinds, plain.kinds);
  assert.deepEqual(repaired.integrity, ['ok']);
  const next = await page.evaluate(start, `${directory}&prompt=Still%20there%3F&answer=Yes.`);
  assert.deepEqual(next.said, ['Hi', 'Hello.', 'Still there?', 'Yes.']);
});

const failedStart = async (t, persist, spoil) => {
  const page = await chrome.page(t);
  await page.goto('/');
  return staged(
    page,
    'a failed start',
    async (persist, spoil) => {
      await import('/dist-test/page.js');
      const { bootKernel } = await import('/kernel.js');
      const kernel = await bootKernel();
      let cut = {};
      const begin = () =>
        startAgent({
          worker: () =>
            new Worker(
              `/dist-test/main-worker.js?${new URLSearchParams({ persist, answer: 'Hello.', ...cut })}`,
              { type: 'module' }
            ),
          kernel: { connect: () => kernel.connect() },
        });
      const texts = (connection) =>
        when(
          [connection.transcript],
          () => connection.transcript.value.entries.some(({ kind }) => kind === 'pi.assistant'),
          'the conversation'
        ).then(() =>
          connection.transcript.value.entries
            .filter(({ kind }) => kind === 'pi.user' || kind === 'pi.assistant')
            .map(({ model }) => model[0].content)
            .map((content) => (typeof content === 'string' ? content : content[0].text))
        );
      const database = async () => {
        let dir = await navigator.storage.getDirectory();
        for (const part of [...persist.split('/').filter(Boolean), '.opaque'])
          dir = await dir.getDirectoryHandle(part);
        for await (const handle of dir.values()) {
          const name = await (await handle.getFile()).slice(0, 14).text();
          if (name === '/agent.sqlite\0') return handle;
        }
      };
      const hash = async () =>
        new Uint8Array(
          await crypto.subtle.digest(
            'SHA-256',
            await (await (await database()).getFile()).arrayBuffer()
          )
        ).join();
      const out = {};
      stage('the first start');
      const first = await begin();
      await (await first.connect()).prompt('Hi');
      await first.release();
      if (spoil === 'cut') cut = { cut: 'header' };
      else {
        const file = await database();
        const writable = await when(
          [every(50)],
          () => file.createWritable({ keepExistingData: true }).catch(() => undefined),
          'the file to be free'
        );
        const { size } = await file.getFile();
        const places = spoil === 'header' ? [4096] : [];
        for (let at = 12288; spoil === 'pages' && at < size; at += 8192) places.push(at);
        for (const position of places)
          await writable.write({ type: 'write', position, data: 'Spoiled' });
        await writable.close();
        out.before = await hash();
      }
      stage('the failed start');
      const owner = await begin();
      out.failed = await owner.connect().then(
        () => null,
        ({ code, message }) => ({ code, message })
      );
      out.again = await owner.connect().then(
        () => null,
        ({ code }) => code
      );
      if (spoil === 'cut') {
        cut = {};
        stage('the next start');
        await owner.restart();
        out.said = await texts(await owner.connect());
      }
      await owner.release();
      if (spoil !== 'cut') out.after = await hash();
      return out;
    },
    persist,
    spoil
  );
};

test('when the conversations cannot be opened, connect() fails at once and says that they are still stored and what to do, and the next start has them', async (t) => {
  const seen = await failedStart(t, '/.slicc/test-unopened', 'cut');
  assert.equal(seen.failed?.code, 'ESTART');
  assert.match(
    seen.failed.message,
    /^SLICC couldn't open your conversations, but they are still stored\. Reload the page to try again\. \(.*closed.*\)$/
  );
  assert.equal(seen.again, 'ESTART');
  assert.deepEqual(seen.said, ['Hi', 'Hello.']);
});

for (const [spoil, code] of [
  ['header', 'SQLITE_NOTADB'],
  ['pages', 'SQLITE_CORRUPT'],
])
  test(`when the database is damaged beyond repair (its ${spoil}), connect() says so and warns against clearing the data, and the file stays as it is`, async (t) => {
    const seen = await failedStart(t, `/.slicc/test-damaged-${spoil}`, spoil);
    assert.equal(seen.failed?.code, 'ESTART');
    assert.match(
      seen.failed.message,
      /^SLICC can't read your conversations because their database is damaged\. SLICC left it as it is\. Report this before you clear this site's data: clearing deletes the conversations for good\. /
    );
    assert.ok(seen.failed.message.includes(`(${code}`), seen.failed.message);
    assert.equal(seen.after, seen.before);
  });
