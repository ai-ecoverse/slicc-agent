import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const REFUSED = "EACCES: This guest link isn't valid any more.";
const UNREACHED = "EHOSTUNREACH: SLICC on the other side can't be reached right now. Try again.";

async function boot(page) {
  await page.goto('/');
  await staged(page, 'the guest joins agent', async () => {
    await import('/dist-test/page.js');
    const unhandled = [];
    addEventListener('unhandledrejection', ({ reason }) => unhandled.push(String(reason)));
    addEventListener('error', ({ message }) => unhandled.push(message));
    const owner = await startAgent({
      worker: () => new Worker('/dist-test/agent-worker.js?answer=Hello.', { type: 'module' }),
    });
    const local = await owner.connect();
    const open = async (id, expiresAt = null) => {
      const opened = await local.control.guestOpen(
        {
          id,
          label: 'Anna',
          agentId: 'cone',
          expiresAt,
          gates: { messages: 'off', tools: 'user' },
        },
        BACKGROUND_CONTEXT
      );
      if (opened.error) throw new Error(opened.error);
      return { id, label: 'Anna' };
    };
    const link = async (guest, passes = () => true) => {
      const out = { passed: 0, closed: false };
      const port = await owner.port({ guest });
      let near;
      out.endpoint = linkEndpoint({
        write: (chunk) => queueMicrotask(() => !out.muted && near.receive(chunk)),
        close: () => {
          out.closed = true;
          near.end();
        },
      });
      out.drop = (error) => {
        out.endpoint.end(error);
        near.end();
      };
      near = bridgePort(port, {
        write: (chunk) => {
          if (!passes(out)) return;
          out.passed += 1;
          out.endpoint.receive(chunk);
          out.heard?.();
        },
        close: () => out.endpoint.end(),
      });
      return out;
    };
    const timers = new Map();
    const setReal = globalThis.setTimeout.bind(globalThis);
    const clearReal = globalThis.clearTimeout.bind(globalThis);
    let next = 2 ** 30;
    let now = 0;
    globalThis.setTimeout = (fn, ms = 0, ...args) => {
      if (!(ms >= 10_000)) return setReal(fn, ms, ...args);
      next += 1;
      timers.set(next, { at: now + ms, fire: () => fn(...args) });
      return next;
    };
    globalThis.clearTimeout = (id) => {
      if (!timers.delete(id)) clearReal(id);
    };
    const advance = (ms) => {
      now += ms;
      for (const [id, timer] of [...timers])
        if (timer.at <= now) {
          timers.delete(id);
          timer.fire();
        }
    };
    const said = (joining) =>
      joining.then(
        async (guest) => {
          await guest.close();
          return `joined ${guest.guest.id}`;
        },
        (error) => `${error.code}: ${error.message}`
      );
    const pause = (ms = 50) => new Promise((resolve) => setReal(resolve, ms));
    const connected = () => local.guests.value.some((seat) => seat.connected);
    const gone = () => when([local.guests], () => !connected(), 'the seat to be left');
    globalThis.joins = {
      owner,
      local,
      open,
      link,
      said,
      timers,
      advance,
      pause,
      gone,
      unhandled,
    };
  });
}

test('a guest whose connection drops at any point of the join reads that the other side can’t be reached, nothing of the try stays, and the same link joins afterwards', async (t) => {
  const page = await chrome.page(t);
  await boot(page);
  const seen = await staged(page, 'dropped joins', async () => {
    const { open, link, said, timers, pause, gone, unhandled } = globalThis.joins;
    const guest = await open('seat-drop');
    const tries = async (error) => {
      const results = [];
      for (let at = 0; at < 50; at += 1) {
        const made = await link(guest, ({ passed }) => passed < at);
        if (at)
          made.heard = () => {
            if (made.passed === at) made.drop(error);
          };
        const joining = said(connectGuest(made.endpoint));
        if (!at) made.drop(error);
        const result = await joining;
        if (result.startsWith('joined')) break;
        results.push(result);
      }
      return results;
    };
    const out = { closed: await tries(), broken: await tries(new Error('the channel broke')) };
    await gone();
    await pause();
    out.timers = timers.size;
    out.unhandled = unhandled;
    out.again = await said(connectGuest((await link(guest)).endpoint));
    return out;
  });
  for (const results of [seen.closed, seen.broken]) {
    assert.ok(results.length >= 3, `dropped before, during and after the hello: ${results.length}`);
    assert.deepEqual([...new Set(results)], [UNREACHED]);
  }
  assert.equal(seen.timers, 0);
  assert.deepEqual(seen.unhandled, []);
  assert.equal(seen.again, 'joined seat-drop');
});

test('a guest who gets no answer for 30 seconds, or none about its seat after the greeting, reads that the other side can’t be reached, the connection is closed, and the same link joins afterwards', async (t) => {
  const page = await chrome.page(t);
  await boot(page);
  const seen = await staged(page, 'unanswered joins', async () => {
    const { open, link, said, timers, advance, pause, gone, unhandled } = globalThis.joins;
    const guest = await open('seat-silent');
    const wait = async (hears, ms) => {
      const made = await link(guest, ({ passed }) => passed < hears);
      let result = 'waiting';
      const joining = said(connectGuest(made.endpoint)).then((text) => {
        result = text;
      });
      await pause(300);
      advance(ms - 1);
      await pause();
      const before = result;
      advance(1);
      await joining;
      await gone();
      return { before, result, closed: made.closed, timers: timers.size };
    };
    const out = { silent: await wait(0, 30_000), greeted: await wait(1, 60_000) };
    await pause();
    out.unhandled = unhandled;
    out.again = await said(connectGuest((await link(guest)).endpoint));
    return out;
  });
  const ended = { before: 'waiting', result: UNREACHED, closed: true, timers: 0 };
  assert.deepEqual(seen.silent, ended);
  assert.deepEqual(seen.greeted, ended);
  assert.deepEqual(seen.unhandled, []);
  assert.equal(seen.again, 'joined seat-silent');
});

test('a guest is told that its link isn’t valid only when the owner’s side says so: a revoked, an expired and an unknown seat and a link without a guest seat are refused, and another version keeps its own message', async (t) => {
  const page = await chrome.page(t);
  await boot(page);
  const seen = await staged(page, 'refused joins', async () => {
    const { owner, local, open, link, said, timers, unhandled } = globalThis.joins;
    const join = async (guest) => said(connectGuest((await link(guest)).endpoint));
    const out = {};
    const revoked = await open('seat-revoked');
    out.valid = await join(revoked);
    await local.control.guestRevoke(revoked.id, BACKGROUND_CONTEXT);
    out.revoked = await join(revoked);
    const expired = await open('seat-expired', Date.now() + 1000);
    await when([local.guests], () => local.guests.value.length === 0, 'the seat to expire');
    out.expired = await join(expired);
    out.unknown = await join({ id: 'seat-unknown', label: 'Anna' });
    out.seatless = await said(connectGuest(await owner.port()));
    const during = await open('seat-during');
    const made = await link(during);
    const greeted = new Promise((resolve) => {
      made.heard = () => {
        made.muted = true;
        resolve();
      };
    });
    const joining = said(connectGuest(made.endpoint));
    await greeted;
    await local.control.guestRevoke(during.id, BACKGROUND_CONTEXT);
    out.during = await joining;
    out.afterwards = await join(during);
    const { port1, port2 } = new MessageChannel();
    port1.postMessage({ hello: { wire: 99, chord: 99 } });
    out.version = (await said(connectGuest(port2))).split(':')[0];
    out.timers = timers.size;
    out.unhandled = unhandled;
    return out;
  });
  assert.deepEqual(seen, {
    valid: 'joined seat-revoked',
    revoked: REFUSED,
    expired: REFUSED,
    unknown: REFUSED,
    seatless: REFUSED,
    during: UNREACHED,
    afterwards: REFUSED,
    version: 'EVERSION',
    timers: 0,
    unhandled: [],
  });
});
