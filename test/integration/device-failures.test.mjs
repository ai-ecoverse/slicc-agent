import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';
import { proxyId } from './fixtures/seeds.mjs';

const chrome = await launch();
after(() => chrome.close());
const seed = { name: 'FAILURE', value: 'SEEDED-VALUE-1', placeholder: proxyId(760) };
const later = (name, value, at) => ({ kind: 'secret', name, value, placeholder: proxyId(at) });
const UNSCRUBBED = 'The error text could not be scrubbed.';
const helpers = () => {
  window.startFailures = async ({ seed, query }) => {
    await import('/dist-test/page.js');
    const { fakeVault } = await import('/dist-test/scrub-receipts.js');
    const until = (check, what) => when([changed, every(50)], check, what);
    const vault = fakeVault([seed]);
    vault.holdReplies(seed.value);
    const params = new URLSearchParams(query);
    const owner = await startTracked({
      worker: () => {
        const worker = new Worker(`/dist-test/failure-worker.js?${params}`, { type: 'module' });
        worker.postMessage({ vault: vault.port, scrub: vault.pair }, [vault.port]);
        vault.welcome({ scrub: vault.pair, locked: false });
        return worker;
      },
    });
    const events = [];
    const record = (...states) => {
      for (const state of states) {
        const add = (value) => events.push(JSON.stringify(value ?? null));
        add(state.value);
        state.subscribe(add);
      }
    };
    const local = await owner.connect();
    const viewer = await owner.connect({ readOnly: true });
    for (const c of [local, viewer]) record(c.transcript, c.views, c.monitor);
    const live = (c) => c.transcript.value?.docs['pi.live'];
    const failures = (c) =>
      (c.transcript.value?.entries ?? [])
        .filter((e) => e.kind === 'pi.assistant')
        .map((e) => e.model[0].errorMessage);
    return { local, viewer, owner, vault, until, events, record, live, failures };
  };
};
async function open(t, query) {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  await staged(
    page,
    'the failing worker',
    async (config) => {
      window.f = await window.startFailures(config);
    },
    { seed, query }
  );
  return page;
}
function clean(events) {
  assert.ok(events.length > 0);
  assert.ok(
    events.every((text) => !text.includes('VALUE-1') && !text.includes('SEEDED-')),
    'a device saw an unscrubbed failure'
  );
}
const steps = [
  ['step', JSON.stringify({ error: `overloaded ${seed.value}` })],
  ['step', JSON.stringify({ error: `Refused ${seed.value}` })],
];

test('monitor problems wait for the vault, are masked when it changes and show a fixed text when their scrub fails', async (t) => {
  const page = await open(t, [
    ['section', `Broken notes ${seed.value}`],
    ['step', JSON.stringify({ answer: 'Fine.' })],
  ]);
  const result = await staged(
    page,
    'held monitor problems',
    async ({ seed, second, third, UNSCRUBBED }) => {
      const { local, viewer, owner, vault, until, events } = f;
      const problem = (c) => c.monitor.value?.problems?.find((p) => p.kind === 'report');
      const both = (check) => [local, viewer].every((c) => check(problem(c)));
      await local.control.monitorOpen(null, false, BACKGROUND_CONTEXT);
      const answer = await local.prompt('Hello.');
      await until(() => vault.heldReplies || problem(local), 'the held problem');
      const early = [problem(local) ?? null, problem(viewer) ?? null];
      if (!vault.heldReplies) {
        await owner.release();
        return { answer, early, events };
      }
      vault.releaseReplies();
      await until(() => both((p) => p?.message.includes(seed.placeholder)), 'the problem');
      const shown = problem(viewer).message;
      vault.holdReplies('Broken notes');
      vault.add(second);
      vault.publish({ needed: true, version: vault.version });
      await until(() => both((p) => !p), 'the masked problems');
      vault.releaseReplies();
      await until(() => both((p) => p?.message.includes(second.placeholder)), 'the new display');
      const again = problem(viewer).message;
      vault.fail('redact', 'EACCES', 'declined fixture text', 'Broken notes');
      vault.add(third);
      vault.publish({ needed: true, version: vault.version });
      await until(() => both((p) => p?.message === UNSCRUBBED), 'the fixed text');
      await owner.release();
      return { answer, early, shown, again, events };
    },
    {
      seed,
      second: later('NOTES', 'Broken notes', 761),
      third: later('UNUSED', 'UNUSED-THIRD', 762),
      UNSCRUBBED,
    }
  );
  assert.equal(result.answer, 'Fine.');
  assert.deepEqual(result.early, [null, null]);
  clean(result.events);
  assert.equal(result.shown, `Broken notes ${seed.placeholder}`);
  assert.equal(result.again, `${proxyId(761)} ${seed.placeholder}`);
});

test("an agent's retry error and last error in the monitor wait for the vault before any device sees them", async (t) => {
  const page = await open(t, steps);
  const result = await staged(
    page,
    'held agent errors',
    async (seed) => {
      const { local, viewer, owner, vault, until, events, live } = f;
      const ctx = BACKGROUND_CONTEXT;
      const cone = (c) => c.monitor.value?.agents?.find((a) => a.id === 'cone');
      const both = (check) => [local, viewer].every((c) => check(cone(c)));
      await local.control.monitorOpen(null, false, ctx);
      const ask = (text) =>
        local.control.send({ text, whenBusy: 'followUp', requestId: null }, ctx);
      const first = await ask('Try.');
      await until(
        () => live(local)?.generation?.retry && (vault.heldReplies || cone(local)?.retry),
        'the held retry'
      );
      const early = [cone(local)?.retry ?? null, cone(viewer)?.retry ?? null];
      if (!vault.heldReplies) {
        await owner.release();
        return { early, events };
      }
      vault.releaseReplies();
      await until(() => both((a) => a?.retry?.error.includes(seed.placeholder)), 'the retry');
      const retry = cone(viewer).retry.error;
      await local.control.abort(ctx);
      await local.control.wait(first.submissionId, ctx);
      vault.holdReplies('Refused');
      const second = await ask('Again.');
      await local.control.wait(second.submissionId, ctx);
      await until(() => vault.heldReplies, 'the held failure');
      const held = [cone(local)?.failed ?? null, cone(viewer)?.failed ?? null];
      vault.releaseReplies();
      await until(() => both((a) => a?.failed?.startsWith('Refused')), 'the last error');
      const failed = cone(viewer).failed;
      const problems = viewer.monitor.value.problems.map((p) => [p.kind, p.message]);
      await owner.release();
      return { early, retry, held, failed, problems, events };
    },
    seed
  );
  assert.deepEqual(result.early, [null, null]);
  clean(result.events);
  assert.equal(result.retry, `overloaded ${seed.placeholder}`);
  assert.ok(result.held.every((text) => text === null || text === result.retry));
  assert.equal(result.failed, `Refused ${seed.placeholder}`);
  assert.deepEqual(
    result.problems.filter(([kind]) => kind === 'retry'),
    [['retry', `overloaded ${seed.placeholder}`]]
  );
  assert.ok(
    result.problems.some(([kind, text]) => kind === 'turn' && text === result.failed),
    'the failed turn is a problem'
  );
});

test('turn and run failure reasons wait for the vault on every device: transcripts, followers, guests, remote watch, prompt and history', async (t) => {
  const page = await open(t, steps);
  const result = await staged(
    page,
    'held failure reasons',
    async (seed) => {
      const { local, viewer, owner, vault, until, events, record, live, failures } = f;
      const ctx = BACKGROUND_CONTEXT;
      const seat = { id: 'seat-1', label: 'Anna' };
      const opened = await local.control.guestOpen(
        {
          ...seat,
          agentId: 'cone',
          expiresAt: null,
          gates: { messages: 'user', tools: 'user' },
        },
        ctx
      );
      if (opened.error) throw new Error(opened.error);
      const guest = await connectGuest(await owner.port({ guest: seat }));
      record(guest.transcript);
      const all = [local, viewer, guest];
      const remote = remoteControl(local);
      const watched = await remote.watch();
      const iterator = watched.events[Symbol.asyncIterator]();
      const seen = [];
      const pump = (async () => {
        for (;;) {
          const { value, done } = await iterator.next();
          if (done) return;
          seen.push(value);
        }
      })();
      const first = await local.control.send(
        { text: 'Try.', whenBusy: 'followUp', requestId: null },
        ctx
      );
      await until(
        () => live(viewer)?.generation?.retry && (vault.heldReplies || failures(viewer)[0]),
        'the held retry'
      );
      const early = { retry: live(viewer).generation.retry.error, failures: failures(viewer) };
      if (!vault.heldReplies) {
        await iterator.return();
        await owner.release();
        return { early, events };
      }
      vault.releaseReplies();
      await until(
        () => all.every((c) => live(c)?.generation?.retry?.error.includes(seed.placeholder)),
        'the retry'
      );
      const retry = live(guest).generation.retry.error;
      await local.control.abort(ctx);
      await local.control.wait(first.submissionId, ctx);
      vault.holdReplies('Refused');
      const prompted = await remote.prompt({ text: 'Again.' });
      const followed = [];
      const following = (async () => {
        for await (const event of prompted.events) followed.push(event);
      })();
      await until(
        () => vault.heldReplies && live(local)?.runFailure?.reason === 'model_error',
        'the held failure'
      );
      const held = live(viewer).runFailure;
      vault.releaseReplies();
      await following;
      await until(
        () => all.every((c) => live(c)?.runFailure?.detail?.includes(seed.placeholder)),
        'the run failure'
      );
      await until(
        () => seen.some((e) => e.t === 'error' && e.message.startsWith('Refused')),
        'the watched failure'
      );
      await iterator.return();
      await pump;
      const history = await remote.history({ before: null, limit: 50 });
      const paged = await viewer.control.entries(
        { agentId: null, limit: 50, order: 'ascending' },
        ctx
      );
      const out = {
        early,
        held,
        retry,
        detail: all.map((c) => live(c).runFailure.detail),
        failures: all.map(failures),
        seen,
        followed,
        history: history.events,
        paged: paged.entries
          .filter((e) => e.kind === 'pi.assistant')
          .map((e) => e.model[0].errorMessage),
        events,
      };
      await guest.close();
      await owner.release();
      return out;
    },
    seed
  );
  const shown = (text) => text.replace(seed.value, seed.placeholder);
  const [retry, refused] = steps.map(([, step]) => shown(JSON.parse(step).error));
  clean([
    ...result.events,
    ...[result.seen, result.followed, result.history, result.paged].map((x) => JSON.stringify(x)),
  ]);
  assert.equal(result.early.retry, '');
  assert.deepEqual(result.early.failures, ['']);
  assert.equal(result.held.detail, '');
  assert.equal(result.retry, retry);
  assert.deepEqual(result.detail, [refused, refused, refused]);
  assert.deepEqual(result.failures, Array(3).fill([retry, refused]));
  assert.deepEqual(result.paged, [retry, refused]);
  for (const events of [result.seen, result.followed, result.history])
    assert.ok(events.some((e) => e.t === 'error' && e.message === refused));
  assert.ok(result.seen.some((e) => e.t === 'notice' && e.text.endsWith(retry)));
  assert.equal(result.followed.at(-1).t, 'end');
  assert.equal(result.followed.at(-1).message, refused);
});
