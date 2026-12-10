import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const REFUSED = "can't contain a lone surrogate or NUL.";

const fixture = readFileSync(new URL('./fixtures/pi-1.6.1-identities.sqlite.gz', import.meta.url));

test('an 8.x profile whose stored request ids, task kinds and document keys pi durable 1.8 would refuse is repaired when it opens, before pi durable migrates it to schema 3: each is rewritten with its record, stays unique, and the session still works', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const seen = await staged(
    page,
    'the seeded profile',
    async (bytes64) => {
      await import('/dist-test/page.js');
      const run = (query, message) =>
        new Promise((resolve) => {
          const worker = new Worker(`/dist-test/identities-worker.js?${query}`, {
            type: 'module',
          });
          worker.onmessage = ({ data }) => {
            worker.terminate();
            resolve(data);
          };
          if (message) worker.postMessage(message);
        });
      const directory = `directory=/identities-${Date.now()}`;
      stage('import the 8.x profile');
      const bytes = Uint8Array.from(atob(bytes64), (char) => char.charCodeAt(0));
      const seeded = await run(`mode=seed&${directory}`, { fixture: bytes });
      if (seeded.error) return seeded;
      stage('read it back as 8.x left it');
      const before = await run(`mode=read&${directory}`);
      stage('open it again');
      const reopened = await run(
        `mode=reopen&${directory}&ids=${encodeURIComponent(JSON.stringify(seeded.ids))}`
      );
      if (reopened.error) return reopened;
      stage('read it back');
      const read = await run(`mode=read&${directory}`);
      return { ids: seeded.ids, before, reopened, read };
    },
    fixture.toString('base64')
  );
  assert.equal(seen.error, undefined, seen.error);
  const shown = (value) => JSON.stringify(value);
  const FFFD = '\uFFFD';
  assert.equal(seen.before.error, undefined, seen.before.error);
  assert.equal(seen.before.schema, 2);
  assert.equal(seen.before.refused, 5);
  assert.deepEqual(seen.ids, [11, 13, 15, 17]);
  assert.deepEqual(seen.reopened.requests, [
    shown(`SEEDED-VALUE-1${FFFD}`),
    shown(`SEEDED-VALUE-2${FFFD}`),
    shown(`SEEDED-VALUE-3${FFFD}`),
    shown(`SEEDED-VALUE-3${FFFD}~2`),
  ]);
  assert.equal(seen.reopened.again, seen.ids[0]);
  assert.ok(!seen.ids.includes(seen.reopened.fresh));
  assert.deepEqual(seen.reopened.doc, { value: 'SEEDED-VALUE-5' });
  assert.equal(seen.reopened.settled, 'done');
  assert.equal(seen.reopened.answer, 'SEEDED-VALUE-7');
  assert.equal(seen.read.error, undefined, seen.read.error);
  assert.equal(seen.read.schema, 3);
  assert.equal(seen.read.refused, 0);
  assert.deepEqual(
    seen.read.pairs.map(([stored, record]) => {
      assert.equal(stored, record);
      return stored;
    }),
    [
      shown(`SEEDED-VALUE-6${FFFD}`),
      shown(`SEEDED-VALUE-1${FFFD}`),
      shown(`SEEDED-VALUE-2${FFFD}`),
      shown(`SEEDED-VALUE-3${FFFD}`),
      shown(`SEEDED-VALUE-3${FFFD}~2`),
      shown(`SEEDED-VALUE-8${FFFD}`),
      shown(`SEEDED-VALUE-4${FFFD}`),
    ]
  );
});

test("send, a guest seat's id and a guest's message refuse an id with a lone surrogate or NUL, so none is stored", async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const seen = await staged(page, 'the refused ids', async () => {
    await import('/dist-test/page.js');
    const LONE = String.fromCharCode(0xd800);
    const NUL = String.fromCharCode(0);
    const owner = await startAgent({
      worker: () => new Worker('/dist-test/agent-worker.js?answer=Hello.', { type: 'module' }),
    });
    const local = await owner.connect();
    stage('send');
    const sends = [];
    for (const requestId of [`SEEDED-VALUE-1${LONE}`, `SEEDED-VALUE-2${NUL}`])
      sends.push(
        await local.control.send(
          { text: 'Hi.', whenBusy: 'followUp', requestId },
          BACKGROUND_CONTEXT
        )
      );
    stage('a guest seat');
    const draft = (id) => ({
      id,
      label: 'SEEDED-VALUE-3',
      agentId: 'cone',
      expiresAt: null,
      gates: { messages: 'off', tools: 'user' },
    });
    const refusedSeat = (await local.control.guestOpen(draft(`seat${NUL}`), BACKGROUND_CONTEXT))
      .error;
    const opened = (await local.control.guestOpen(draft('seeded-seat'), BACKGROUND_CONTEXT)).error;
    stage("a guest's message");
    const guest = await connectGuest(
      await owner.port({ guest: { id: 'seeded-seat', label: 'SEEDED-VALUE-3' } })
    );
    const proposed = await guest.propose({ text: 'Hi.', requestId: `SEEDED-VALUE-4${LONE}` });
    const sent = await guest.control.send(
      { text: 'Hi.', whenBusy: 'followUp', requestId: `SEEDED-VALUE-5${NUL}` },
      BACKGROUND_CONTEXT
    );
    stage('a prompt that is let through');
    const answer = await local.prompt('Still there?');
    const users = (local.transcript.value?.entries ?? []).filter(
      (entry) => entry.kind === 'pi.user'
    ).length;
    await guest.close();
    await local.close();
    await owner.release();
    return { sends, refusedSeat, opened, proposed, sent, answer, users };
  });
  assert.deepEqual(
    seen.sends,
    [1, 2].map(() => ({
      accepted: false,
      submissionId: null,
      error: { code: 'EINVAL', message: `A request id ${REFUSED}` },
    }))
  );
  assert.equal(seen.refusedSeat, `A guest seat's id ${REFUSED}`);
  assert.equal(seen.opened, null);
  assert.deepEqual(seen.proposed, {
    state: 'unanswered',
    submissionId: null,
    reason: 'request-id',
  });
  assert.deepEqual(seen.sent, {
    accepted: false,
    submissionId: null,
    error: { code: 'EACCES', message: `A message's request id ${REFUSED}` },
  });
  assert.equal(seen.answer, 'Hello.');
  assert.equal(seen.users, 1);
});

const helpers = () => {
  window.write = async (path, text) => {
    let dir = await navigator.storage.getDirectory();
    const parts = path.split('/').filter(Boolean);
    const name = parts.pop();
    for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
    const writable = await (await dir.getFileHandle(name, { create: true })).createWritable();
    await writable.write(text);
    await writable.close();
  };
  window.licks = () => window.agent.messages().filter((message) => message.role === 'lick');
};

test('a webhook delivery whose id holds a lone surrogate or NUL is refused, from a process and from the page, and never licks', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  await staged(page, 'the webhook agent', async () => {
    await window.write('/home/.slicc/webhooks/hook.json', '{"message":"SEEDED-VALUE-1"}');
    await import('/dist-test/page.js');
    stage('the kernel');
    const { bootKernel } = await import('/kernel.js');
    window.kernel = await bootKernel();
    stage('the agent');
    const owner = await startAgent({
      worker: () =>
        new Worker('/dist-test/main-worker.js?answer=Noted.&answer=Noted.', { type: 'module' }),
      kernel: { connect: () => window.kernel.connect() },
    });
    window.connection = await owner.connect();
    window.agent = createAgentModel(window.connection, { storage: localStorage }).agent;
    await window.agent.ready();
    window.send = async (raw) => {
      const command = ['bash', '-c', 'agent send "$@"', 'agent', 'cone', '--lick=webhook'];
      const ran = await window.kernel.run([...command, '--source', 'hook', raw]);
      return { status: ran.status, said: `${ran.stdout}${ran.stderr}` };
    };
    stage('the webhook');
    for (let at = 0; at < 300; at++) {
      const sent = await window.send('{"eventId":"SEEDED-VALUE-2","name":"n","data":{}}');
      if (sent.status === 0) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('the webhook never became known');
  });
  const seen = await staged(page, 'the refused deliveries', async () => {
    await when(
      [heard(window.agent, 'messages')],
      () => window.licks().length === 1,
      'the first lick'
    );
    const fromProcess = await window.send(
      '{"eventId":"SEEDED-VALUE-3\\u0000","name":"n","data":{}}'
    );
    const fromPage = await window.connection.control
      .webhook(
        'hook',
        { id: `SEEDED-VALUE-4${String.fromCharCode(0xdc00)}`, body: 'b' },
        BACKGROUND_CONTEXT
      )
      .then(
        (result) => JSON.stringify(result),
        (error) => error.message
      );
    const kept = await window.connection.control.webhook(
      'hook',
      { id: 'SEEDED-VALUE-5', body: 'b' },
      BACKGROUND_CONTEXT
    );
    await when(
      [heard(window.agent, 'messages')],
      () => window.licks().length === 2,
      'the second lick'
    );
    return { fromProcess, fromPage, kept, licks: window.licks().length };
  });
  assert.equal(seen.fromProcess.status, 1);
  assert.match(
    seen.fromProcess.said,
    /agent: A webhook delivery's id can't contain a lone surrogate or NUL\./
  );
  assert.match(seen.fromPage, /A webhook delivery's id can't contain a lone surrogate or NUL\./);
  assert.deepEqual(seen.kept, { delivered: true });
  assert.equal(seen.licks, 2);
});
