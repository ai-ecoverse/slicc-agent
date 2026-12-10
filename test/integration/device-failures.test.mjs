import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';
import { proxyId } from './fixtures/seeds.mjs';

const chrome = await launch();
after(() => chrome.close());
const MARKERS = {
  report: 'SEEDED-REPORT-1',
  retry: 'SEEDED-RETRY-1',
  turn: 'SEEDED-TURN-1',
  diag: 'SEEDED-DIAG-1',
  partial: 'SEEDED-PARTIAL-1',
  cretry: 'SEEDED-CRETRY-1',
  compact: 'SEEDED-COMPACT-1',
  judge: 'SEEDED-JUDGE-1',
  admit: 'SEEDED-ADMIT-1',
  note: 'SEEDED-NOTE-1',
};
const seeds = Object.entries(MARKERS).map(([name, value], at) => ({
  name: name.toUpperCase(),
  value,
  placeholder: proxyId(760 + at),
}));
const ph = (name) => seeds.find((seed) => seed.value === MARKERS[name]).placeholder;
const later = (name, value, at) => ({ kind: 'secret', name, value, placeholder: proxyId(at) });
const UNSCRUBBED = 'The error text could not be scrubbed.';
const HELD = 'The error text is waiting for the vault.';
const step = (fields) => ['step', JSON.stringify(fields)];
const helpers = () => {
  window.startFailures = async ({ seeds, query, hold }) => {
    await import('/dist-test/page.js');
    const { fakeVault } = await import('/dist-test/scrub-receipts.js');
    const until = (check, what) => when([changed, every(50)], check, what);
    const vault = fakeVault(seeds);
    if (hold) vault.holdReplies(hold);
    let worker;
    const owner = await startTracked({
      worker: () => {
        worker = new Worker(`/dist-test/failure-worker.js?${new URLSearchParams(query)}`, {
          type: 'module',
        });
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
    const answers = (c) =>
      (c.transcript.value?.entries ?? []).filter((e) => e.kind === 'pi.assistant');
    const failures = (c) => answers(c).map((e) => e.model[0].errorMessage);
    const post = (message) =>
      new Promise((resolve) => {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = ({ data }) => {
          port1.close();
          resolve(data);
        };
        worker.postMessage({ ...message, done: port2 }, [port2]);
      });
    const pump = (events) => {
      const seen = [];
      const iterator = events[Symbol.asyncIterator]();
      const done = (async () => {
        for (;;) {
          const next = await iterator.next();
          if (next.done) return;
          seen.push(next.value);
        }
      })();
      return { seen, done, stop: () => iterator.return() };
    };
    return {
      local,
      viewer,
      owner,
      vault,
      until,
      events,
      record,
      live,
      answers,
      failures,
      post,
      pump,
    };
  };
};
async function open(t, query, hold = 'SEEDED-', sealed = seeds) {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  await staged(
    page,
    'the failing worker',
    async (config) => {
      window.f = await window.startFailures(config);
    },
    { seeds: sealed, query, hold }
  );
  return page;
}
function clean(events, also = []) {
  assert.ok(events.length > 0);
  for (const text of events)
    for (const value of ['SEEDED-', ...also])
      assert.ok(!text.includes(value), `a device saw ${value} in ${text.slice(0, 300)}`);
}

test('monitor problems wait for the vault, scrub before the cut, keep their ids and times across a vault change and show a fixed text when refused', async (t) => {
  const report = `Broken notes ${'n'.repeat(140)} ${MARKERS.report} tail`;
  const page = await open(t, [['section', report], step({ answer: 'Fine.' })]);
  const result = await staged(
    page,
    'held monitor problems',
    async ({ second, third, UNSCRUBBED }) => {
      const { local, viewer, owner, vault, until, events } = f;
      const problem = (c) => c.monitor.value?.problems?.find((p) => p.kind === 'report');
      const both = (check) => [local, viewer].every((c) => check(problem(c)));
      const marks = (c) => c.monitor.value.problems.map(({ id, at }) => [id, at]);
      await local.control.monitorOpen(null, false, BACKGROUND_CONTEXT);
      const answer = await local.prompt('Hello.');
      await until(() => vault.heldReplies || problem(local), 'the held problem');
      const early = [problem(local) ?? null, problem(viewer) ?? null];
      if (!vault.heldReplies) {
        await owner.release();
        return { answer, early, events };
      }
      vault.releaseReplies();
      await until(() => both((p) => p?.message.startsWith('Broken notes')), 'the problem');
      const shown = problem(viewer).message;
      const before = marks(viewer);
      vault.holdReplies('Broken notes');
      vault.add(second);
      vault.publish({ needed: true, version: vault.version });
      await until(() => both((p) => !p), 'the masked problems');
      vault.releaseReplies();
      await until(() => both((p) => p?.message.startsWith(second.placeholder)), 'the new display');
      const again = marks(viewer);
      vault.fail('redact', 'EACCES', 'declined fixture text', 'Broken notes');
      vault.add(third);
      vault.publish({ needed: true, version: vault.version });
      await until(() => both((p) => p?.message === UNSCRUBBED), 'the fixed text');
      await owner.release();
      return { answer, early, shown, before, again, events };
    },
    {
      second: later('NOTES', 'Broken notes', 770),
      third: later('UNUSED', 'UNUSED-THIRD', 771),
      UNSCRUBBED,
    }
  );
  assert.equal(result.answer, 'Fine.');
  assert.deepEqual(result.early, [null, null]);
  clean(result.events);
  assert.equal(result.shown, `Broken notes ${'n'.repeat(140)} fnox_…`);
  assert.deepEqual(result.again, result.before);
});

test("an agent's retry error and last error in the monitor wait for the vault before any device sees them", async (t) => {
  const page = await open(t, [
    step({ error: `overloaded ${MARKERS.retry}` }),
    step({ error: `Refused ${MARKERS.turn}` }),
  ]);
  const result = await staged(page, 'held agent errors', async () => {
    const { local, viewer, owner, vault, until, events, live } = f;
    const ctx = BACKGROUND_CONTEXT;
    const cone = (c) => c.monitor.value?.agents?.find((a) => a.id === 'cone');
    const both = (check) => [local, viewer].every((c) => check(cone(c)));
    await local.control.monitorOpen(null, false, ctx);
    const ask = (text) => local.control.send({ text, whenBusy: 'followUp', requestId: null }, ctx);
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
    await until(() => both((a) => a?.retry?.error.startsWith('overloaded fnox_')), 'the retry');
    const retry = cone(viewer).retry.error;
    await local.control.abort(ctx);
    await local.control.wait(first.submissionId, ctx);
    vault.holdReplies('SEEDED-');
    const second = await ask('Again.');
    const settled = await local.control.wait(second.submissionId, ctx);
    await until(() => vault.heldReplies, 'the held failure');
    const held = [cone(local)?.failed ?? null, cone(viewer)?.failed ?? null];
    vault.releaseReplies();
    await until(() => both((a) => a?.failed?.startsWith('Refused')), 'the last error');
    const failed = cone(viewer).failed;
    const problems = viewer.monitor.value.problems.map((p) => [p.kind, p.message]);
    await owner.release();
    return { early, retry, held, failed, problems, events, settled };
  });
  assert.deepEqual(result.early, [null, null]);
  clean(result.events);
  assert.equal(result.retry, `overloaded ${ph('retry')}`);
  assert.ok(result.held.every((text) => text === null || text === result.retry));
  assert.equal(result.failed, `Refused ${ph('turn')}`);
  assert.deepEqual(result.settled, { status: 'unanswered', text: null, reason: 'model_error' });
  assert.deepEqual(
    result.problems.filter(([kind]) => kind === 'retry'),
    [['retry', `overloaded ${ph('retry')}`]]
  );
  assert.ok(result.problems.some(([kind, text]) => kind === 'turn' && text === result.failed));
});

test('turn and run failure reasons and answer diagnostics wait for the vault on every device: transcripts, followers, guests, remote watch, prompt and history', async (t) => {
  const page = await open(t, [
    step({ error: `overloaded ${MARKERS.retry}` }),
    step({ error: `Refused ${MARKERS.turn}`, diagnostics: MARKERS.diag }),
  ]);
  const result = await staged(page, 'held failure reasons', async () => {
    const { local, viewer, owner, vault, until, events, record, live, answers, failures, pump } = f;
    const ctx = BACKGROUND_CONTEXT;
    const seat = { id: 'seat-1', label: 'Anna' };
    const opened = await local.control.guestOpen(
      { ...seat, agentId: 'cone', expiresAt: null, gates: { messages: 'user', tools: 'user' } },
      ctx
    );
    if (opened.error) throw new Error(opened.error);
    const guest = await connectGuest(await owner.port({ guest: seat }));
    record(guest.transcript);
    const all = [local, viewer, guest];
    const remote = remoteControl(local);
    const watched = pump((await remote.watch()).events);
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
      await watched.stop();
      await owner.release();
      return { early, events };
    }
    vault.releaseReplies();
    await until(
      () => all.every((c) => live(c)?.generation?.retry?.error.startsWith('overloaded fnox_')),
      'the retry'
    );
    const retry = live(guest).generation.retry.error;
    await local.control.abort(ctx);
    await local.control.wait(first.submissionId, ctx);
    vault.holdReplies('SEEDED-');
    const prompted = await remote.prompt({ text: 'Again.' });
    const followed = pump(prompted.events);
    await until(
      () => vault.heldReplies && live(local)?.runFailure?.reason === 'model_error',
      'the held failure'
    );
    const held = live(viewer).runFailure;
    vault.releaseReplies();
    await followed.done;
    await until(
      () => all.every((c) => live(c)?.runFailure?.detail?.startsWith('Refused fnox_')),
      'the run failure'
    );
    await until(
      () => watched.seen.some((e) => e.t === 'run' && e.state === 'end' && e.reason === 'error'),
      'the watched failure'
    );
    await watched.stop();
    await watched.done;
    const history = await remote.history({ before: null, limit: 50 });
    const paged = await viewer.control.entries(
      { agentId: null, limit: 50, order: 'ascending' },
      ctx
    );
    const pagedAnswers = paged.entries.filter((e) => e.kind === 'pi.assistant');
    const out = {
      early,
      held,
      retry,
      detail: all.map((c) => live(c).runFailure.detail),
      failures: all.map(failures),
      diagnostics: [...all.flatMap(answers), ...pagedAnswers].map(
        (e) => 'diagnostics' in e.model[0]
      ),
      seen: watched.seen,
      followed: followed.seen,
      history: history.events,
      paged: pagedAnswers.map((e) => e.model[0].errorMessage),
      events,
    };
    await guest.close();
    await owner.release();
    return out;
  });
  const retry = `overloaded ${ph('retry')}`;
  const refused = `Refused ${ph('turn')}`;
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
  assert.ok(
    result.diagnostics.length >= 8 && result.diagnostics.every((kept) => !kept),
    JSON.stringify(result.diagnostics)
  );
  for (const events of [result.seen, result.followed, result.history])
    assert.ok(events.some((e) => e.t === 'error' && e.message === refused));
  assert.ok(result.history.some((e) => e.t === 'error' && e.message === retry));
  assert.ok(result.seen.some((e) => e.t === 'notice' && e.text.endsWith(retry)));
  assert.deepEqual(result.followed.at(-1), { t: 'end', reason: 'error', message: refused });
});

test('a streamed answer reaches no device with its diagnostics, while partial or committed', async (t) => {
  const answer = `A streamed answer ${'word '.repeat(40)}done.`;
  const page = await open(t, [['tps', '40'], step({ answer, diagnostics: MARKERS.partial })], null);
  const result = await staged(page, 'a diagnosed partial', async () => {
    const { local, viewer, owner, until, events, live, answers } = f;
    const partials = [];
    viewer.transcript.subscribe((v) => {
      const message = v?.docs['pi.live']?.generation?.message;
      if (message) partials.push(message);
    });
    const said = await local.prompt('Stream.');
    await until(() => answers(viewer).length, 'the committed answer');
    const committed = answers(viewer).map((e) => e.model[0]);
    await owner.release();
    return { said, partials, committed, events, live: live(viewer) ?? null };
  });
  clean(result.events, ['Diagnosed', 'Body ']);
  assert.equal(result.said, answer);
  assert.ok(result.partials.length > 0, 'a partial was shown');
  assert.ok(result.partials.every((message) => !('diagnostics' in message)));
  assert.ok(result.committed.every((message) => !('diagnostics' in message)));
});

test('a blocking compaction retry and failure, and the run failure with no answer they leave, wait for the vault on devices and in a remote prompt', async (t) => {
  const page = await open(
    t,
    [
      ['compact', ''],
      ['delay', '3000'],
      step({ answer: 'First answer.' }),
      step({ error: `overloaded ${MARKERS.cretry}` }),
      step({ error: `Summary refused ${MARKERS.compact}` }),
    ],
    'SEEDED-C'
  );
  const result = await staged(
    page,
    'held compaction texts',
    async (marker) => {
      const { local, viewer, owner, vault, until, events, live, answers, pump } = f;
      const compacting = (c) => live(c)?.compactions?.[0];
      await local.prompt('One.');
      const remote = remoteControl(local);
      const prompted = await remote.prompt({ text: 'Two.' });
      const followed = pump(prompted.events);
      await until(
        () => compacting(viewer)?.retry && vault.heldReplies,
        'the held compaction retry'
      );
      const early = compacting(viewer).retry.error;
      vault.releaseReplies();
      await until(
        () => compacting(viewer)?.retry?.error.startsWith('overloaded fnox_'),
        'the compaction retry'
      );
      await until(
        () => compacting(local)?.retry?.error.startsWith('overloaded fnox_'),
        'the owner compaction retry'
      );
      const retry = compacting(local).retry.error;
      vault.holdReplies(marker);
      await until(
        () =>
          vault.heldReplies &&
          [local, viewer].every((c) => live(c)?.compactionFailure && live(c)?.runFailure),
        'the held compaction failure'
      );
      const masked = [local, viewer].map((c) => [
        live(c).compactionFailure.error,
        live(c).runFailure.detail,
      ]);
      await new Promise((resolve) => setTimeout(resolve, 300));
      const ended = followed.seen.some(
        (e) => e.t === 'end' || (e.t === 'run' && e.state === 'end')
      );
      vault.releaseReplies();
      await followed.done;
      await until(
        () => [local, viewer].every((c) => live(c)?.runFailure?.detail?.includes('fnox_')),
        'the run failure'
      );
      const history = await remote.history({ before: null, limit: 50 });
      const out = {
        early,
        retry,
        masked,
        ended,
        failure: live(viewer).compactionFailure.error,
        detail: live(viewer).runFailure.detail,
        answers: answers(viewer).length,
        followed: followed.seen,
        history: history.events,
        events,
      };
      await owner.release();
      return out;
    },
    MARKERS.compact
  );
  clean([...result.events, JSON.stringify(result.followed), JSON.stringify(result.history)]);
  const failure = `Summarization failed: Summary refused ${ph('compact')}`;
  assert.equal(result.early, '');
  assert.equal(result.retry, `overloaded ${ph('cretry')}`);
  assert.deepEqual(result.masked, [
    ['', ''],
    ['', ''],
  ]);
  assert.equal(result.ended, false, 'the prompt ended before its failure was scrubbed');
  assert.equal(result.failure, failure);
  assert.equal(result.detail, `Compaction failed: ${failure}`);
  assert.equal(result.answers, 1, 'the failed run left no answer');
  assert.ok(result.followed.some((e) => e.t === 'error' && e.message === result.detail));
  assert.deepEqual(result.followed.at(-1), { t: 'end', reason: 'error', message: result.detail });
});

test("the judge's audit entry error waits for the vault on every device and in paged entries", async (t) => {
  const page = await open(t, [], MARKERS.judge);
  const result = await staged(
    page,
    'a held audit entry',
    async (text) => {
      const { local, viewer, owner, vault, until, events, post } = f;
      const audit = (c) =>
        c.transcript.value?.entries.find((e) => e.kind === 'slicc.approval-verdict');
      await post({ verdict: text });
      await until(() => audit(viewer) && vault.heldReplies, 'the held audit entry');
      const early = [audit(local).data.error, audit(viewer).data.error];
      vault.releaseReplies();
      await until(() => audit(viewer).data.error.includes('fnox_'), 'the audit entry');
      const paged = await viewer.control.entries({ agentId: null, limit: 10 }, BACKGROUND_CONTEXT);
      const out = {
        early,
        shown: [audit(local).data.error, audit(viewer).data.error],
        paged: paged.entries.find((e) => e.kind === 'slicc.approval-verdict').data.error,
        events,
      };
      await owner.release();
      return out;
    },
    `Judge failed: ${MARKERS.judge}`
  );
  clean(result.events);
  const shown = `Judge failed: ${ph('judge')}`;
  assert.deepEqual(result.early, ['', '']);
  assert.deepEqual(result.shown, [shown, shown]);
  assert.equal(result.paged, shown);
});

test('a refused send is shown at the vault version current when it is shown, and does not hold other sends', async (t) => {
  const page = await open(t, [], MARKERS.admit);
  const result = await staged(
    page,
    'a held refusal',
    async ({ agentId, late }) => {
      const { local, owner, vault, until } = f;
      const ctx = BACKGROUND_CONTEXT;
      let done = false;
      const sent = local.control
        .send({ text: 'Hi.', whenBusy: 'followUp', requestId: null, agentId }, ctx)
        .then((response) => {
          done = true;
          return response;
        });
      await until(() => vault.heldReplies || done, 'the held refusal');
      const early = done;
      const listed = await Promise.race([
        local.control.send({ text: '/secrets', whenBusy: 'followUp', requestId: null }, ctx),
        new Promise((resolve) => setTimeout(() => resolve('blocked'), 3000)),
      ]);
      const meanwhile = { done, held: vault.heldReplies };
      const version = local.vault.value.version;
      vault.add(late);
      vault.publish({ needed: true, version: vault.version });
      await until(() => local.vault.value.version > version, 'the newer vault version');
      await new Promise((resolve) => setTimeout(resolve, 200));
      vault.releaseReplies();
      const response = await sent;
      const missing = await remoteControl(local, { agent: () => agentId })
        .prompt({ text: 'Hi.' })
        .then(
          () => null,
          (error) => ({ code: error.code, message: error.message })
        );
      await owner.release();
      return { early, listed, meanwhile, response, missing };
    },
    {
      agentId: `agent ${MARKERS.admit} LATE-SEAL-VALUE-1`,
      late: later('LATE', 'LATE-SEAL-VALUE-1', 773),
    }
  );
  assert.equal(result.early, false);
  assert.equal(result.listed.accepted, true, JSON.stringify(result.listed));
  assert.equal(result.meanwhile.done, false);
  assert.ok(result.meanwhile.held > 0);
  assert.deepEqual(result.response, {
    accepted: false,
    submissionId: null,
    error: {
      code: 'failed',
      message: `There is no agent agent ${ph('admit')} ${proxyId(773)}.`,
    },
  });
  assert.deepEqual(result.missing, {
    code: 'ENOENT',
    message: `ENOENT: There is no agent agent ${ph('admit')} ${proxyId(773)}.`,
  });
});

test("a running tool call's diagnostics reach devices scrubbed and without their code", async (t) => {
  const page = await open(
    t,
    [['note', MARKERS.note], step({ tool: 'note_failure' }), step({ answer: 'Noted it.' })],
    MARKERS.note
  );
  const result = await staged(page, 'a held tool note', async () => {
    const { local, viewer, owner, vault, until, events, live, answers, post } = f;
    const ctx = BACKGROUND_CONTEXT;
    const notes = (c) => live(c)?.tools?.[0]?.diagnostics;
    const sent = await local.control.send(
      { text: 'Note it.', whenBusy: 'followUp', requestId: null },
      ctx
    );
    await until(
      () => [local, viewer].every((c) => notes(c)?.length) && vault.heldReplies,
      'the held tool note'
    );
    const early = [notes(local), notes(viewer)];
    vault.releaseReplies();
    await until(
      () => [local, viewer].every((c) => notes(c)?.[0]?.message.includes('fnox_')),
      'the tool note'
    );
    const shown = notes(viewer);
    await post({ finish: true });
    await local.control.wait(sent.submissionId, ctx);
    await until(() => answers(viewer).length === 2, 'the answer');
    await owner.release();
    return { early, shown, events };
  });
  clean(result.events);
  const held = [{ severity: 'error', message: '' }];
  assert.deepEqual(result.early, [held, held]);
  assert.deepEqual(result.shown, [{ severity: 'error', message: `Tool note ${ph('note')}` }]);
});

test('a vault version bump while a send and a remote watch are in flight rejects neither: the send streams to its end, the watch streams on, and every hold stays bound', async (t) => {
  const page = await open(
    t,
    [['note', 'quiet note'], step({ tool: 'note_failure' }), step({ answer: 'Noted it.' })],
    null
  );
  const result = await staged(
    page,
    'a vault bump in flight',
    async ({ late }) => {
      const { local, viewer, owner, vault, until, live, answers, post, pump } = f;
      const ctx = BACKGROUND_CONTEXT;
      const outcome = (promise) =>
        promise.then(
          (value) => ({ value }),
          (error) => ({ code: error.code ?? null, message: error.message })
        );
      const watched = pump((await remoteControl(viewer).watch({ busy: true })).events);
      const sending = await remoteControl(local).prompt({ text: 'Note it.' });
      const prompted = pump(sending.events);
      const done = prompted.done.then(
        () => 'streamed',
        (error) => ({ code: error.code ?? null, message: error.message })
      );
      await until(() => live(local)?.tools?.length && live(viewer)?.tools?.length, 'the tool call');
      const version = local.vault.value.version;
      vault.add(late);
      vault.publish({ needed: true, version: vault.version });
      await until(
        () => [local, viewer].every((c) => c.vault.value.version > version),
        'the newer vault version'
      );
      const during = await outcome(viewer.control.changesOpen(ctx));
      const open = prompted.seen.some((e) => e.t === 'end');
      await post({ finish: true });
      const finished = await done;
      await until(() => answers(viewer).length === 2, 'the answer');
      await until(() => watched.seen.some((e) => e.t === 'busy' && !e.busy), 'the idle line');
      const ended = watched.seen.filter((e) => e.t === 'end');
      await watched.stop();
      await watched.done;
      const after = await outcome(local.control.changesOpen(ctx));
      await owner.release();
      return {
        delivered: sending.delivered,
        open,
        finished,
        end: prompted.seen.at(-1),
        texts: prompted.seen
          .filter((e) => e.t === 'text')
          .map((e) => e.delta)
          .join(''),
        during,
        after,
        ended,
        runs: watched.seen.filter((e) => e.t === 'run').map((e) => e.state),
      };
    },
    { late: later('LATE', 'LATE-BUMP-VALUE-1', 780) }
  );
  assert.equal(result.delivered, 'run');
  assert.equal(result.open, false, 'the send was still streaming when the vault moved');
  assert.equal(result.finished, 'streamed');
  assert.equal(result.end.t, 'end');
  assert.equal(result.end.reason, 'stop', JSON.stringify(result.end));
  assert.equal(result.texts, 'Noted it.');
  assert.deepEqual(result.during, { value: null });
  assert.deepEqual(result.after, { value: null });
  assert.deepEqual(result.ended, [], 'the watch was not ended by the bump');
  assert.deepEqual(result.runs, ['start', 'end']);
});

const shapeOf = (events) =>
  events
    .filter((e) => e.t !== 'notice' || !e.text.includes('vault'))
    .map((e) => {
      if (e.t === 'busy') return `busy:${e.busy}`;
      if (e.t === 'run') return `run:${e.state}${e.reason ? `:${e.reason}` : ''}`;
      if (e.t === 'error') return `error:${e.message === HELD ? 'held' : e.message}`;
      if (e.t === 'text') return `text:${e.delta}`;
      if (e.t === 'user') return `user:${e.text}`;
      return e.t;
    });

test('with the vault ready and nothing held, a remote watch and prompt get the scrubbed error texts', async (t) => {
  const page = await open(
    t,
    [step({ error: `Refused ${MARKERS.turn}` }), step({ error: `Again ${MARKERS.turn}` })],
    null
  );
  const result = await staged(page, 'ready failure texts', async () => {
    const { local, owner, until, pump } = f;
    const ctx = BACKGROUND_CONTEXT;
    const remote = remoteControl(local);
    const watched = pump((await remote.watch({ busy: true })).events);
    const sent = await local.control.send(
      { text: 'One.', whenBusy: 'followUp', requestId: null },
      ctx
    );
    await local.control.wait(sent.submissionId, ctx);
    await until(() => watched.seen.some((e) => e.t === 'busy' && !e.busy), 'the idle line');
    const prompted = pump((await remote.prompt({ text: 'Two.' })).events);
    await prompted.done;
    await until(
      () => watched.seen.filter((e) => e.t === 'busy' && !e.busy).length === 2,
      'the second idle line'
    );
    await watched.stop();
    await watched.done;
    await owner.release();
    return { watched: watched.seen, prompted: prompted.seen };
  });
  clean([JSON.stringify(result.watched), JSON.stringify(result.prompted)]);
  const first = `Refused ${ph('turn')}`;
  const second = `Again ${ph('turn')}`;
  const errors = (events) => events.filter((e) => e.t === 'error').map((e) => e.message);
  assert.deepEqual(errors(result.watched), [first, first, second, second]);
  assert.deepEqual(errors(result.prompted), [second, second]);
  assert.deepEqual(result.prompted.at(-1), { t: 'end', reason: 'error', message: second });
});

test('closing a remote watch while an error text waits for the vault releases its watch at once', async (t) => {
  const page = await open(t, [step({ error: `Refused ${MARKERS.turn}` })], MARKERS.turn);
  const result = await staged(page, 'a closed held watch', async () => {
    const { local, owner, vault, until, failures, post } = f;
    const ctx = BACKGROUND_CONTEXT;
    const before = await post({ watches: true });
    const request = { agentId: null, since: null, thinking: false };
    const opened = await local.remote.watch(request, ctx);
    const during = await post({ watches: true });
    const sent = await local.control.send(
      { text: 'One.', whenBusy: 'followUp', requestId: null },
      ctx
    );
    await local.control.wait(sent.submissionId, ctx);
    await until(() => failures(local).length === 1 && vault.heldReplies, 'the held error');
    const seen = [];
    while (!seen.some((e) => e.t === 'user')) {
      const batch = await local.remote.next(opened.stream, 200, ctx);
      seen.push(...batch.events);
    }
    seen.push(...(await local.remote.next(opened.stream, 200, ctx)).events);
    const started = Date.now();
    await local.remote.close(opened.stream, ctx);
    const took = Date.now() - started;
    const after = await post({ watches: true });
    const next = await local.remote.next(opened.stream, 0, ctx);
    vault.releaseReplies();
    await owner.release();
    return { before, during, after, took, seen, next };
  });
  assert.equal(result.during, result.before + 1);
  assert.equal(result.after, result.before, 'the closed watch was left attached');
  assert.ok(result.took < 1000, `closing took ${result.took} ms`);
  assert.deepEqual(
    result.seen.filter((e) => e.t !== 'notice').map((e) => e.t),
    ['run', 'user']
  );
  assert.deepEqual(result.next, { events: [], done: true });
});

test('a whitespace-only error adds no event and no empty end message to a remote watch or prompt', async (t) => {
  const page = await open(t, [step({ error: '   ' }), step({ error: '   ' })], null);
  const result = await staged(page, 'blank errors', async () => {
    const { local, owner, until, pump } = f;
    const ctx = BACKGROUND_CONTEXT;
    const remote = remoteControl(local);
    const watched = pump((await remote.watch({ busy: true })).events);
    const sent = await local.control.send(
      { text: 'One.', whenBusy: 'followUp', requestId: null },
      ctx
    );
    await local.control.wait(sent.submissionId, ctx);
    await until(() => watched.seen.some((e) => e.t === 'busy' && !e.busy), 'the idle line');
    const prompted = pump((await remote.prompt({ text: 'Two.' })).events);
    await prompted.done;
    await until(
      () => watched.seen.filter((e) => e.t === 'busy' && !e.busy).length === 2,
      'the second idle line'
    );
    await watched.stop();
    await watched.done;
    await owner.release();
    return { watched: watched.seen, prompted: prompted.seen };
  });
  const run = (text) => [
    'busy:true',
    'run:start',
    `user:${text}`,
    'error:',
    'run:end:error',
    'busy:false',
  ];
  assert.deepEqual(shapeOf(result.watched), [...run('One.'), ...run('Two.')]);
  assert.deepEqual(shapeOf(result.prompted), [
    'user:Two.',
    'run:start',
    'error:',
    'run:end:error',
    'end',
  ]);
  assert.deepEqual(result.prompted.at(-1), { t: 'end', reason: 'error' });
});

test('a failure text scrubbed before a later seal is not delivered once the vault version has moved', async (t) => {
  const late = 'LATE-STAMP-1';
  const page = await open(
    t,
    [
      ['delay', '300'],
      step({ error: `overloaded ${MARKERS.retry}` }),
      step({ error: `Refused ${late}` }),
    ],
    MARKERS.retry
  );
  const result = await staged(
    page,
    'a seal between scrub and delivery',
    async ({ sealed }) => {
      const { local, owner, vault, until, live } = f;
      const ctx = BACKGROUND_CONTEXT;
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const opened = await local.remote.watch({ agentId: null, since: null, thinking: false }, ctx);
      const sent = await local.control.send(
        { text: 'Try.', whenBusy: 'followUp', requestId: null },
        ctx
      );
      await local.control.wait(sent.submissionId, ctx);
      await until(() => live(local)?.runFailure, 'the failed run');
      await sleep(300);
      const held = vault.heldReplies;
      const version = local.vault.value.version;
      vault.add(sealed);
      vault.publish({ needed: true, version: vault.version });
      await until(() => local.vault.value.version > version, 'the newer vault version');
      const events = [];
      for (let i = 0; i < 20 && !events.some((e) => e.t === 'run' && e.state === 'end'); i++)
        events.push(...(await local.remote.next(opened.stream, 500, ctx)).events);
      await local.remote.close(opened.stream, ctx);
      vault.releaseReplies();
      await owner.release();
      return { held, events };
    },
    { sealed: later('STAMP', late, 775) }
  );
  assert.ok(result.held > 0, 'the retry text was still held');
  clean([JSON.stringify(result.events)], ['LATE-STAMP']);
  const errors = result.events.filter((e) => e.t === 'error');
  assert.equal(errors.length, 3, JSON.stringify(result.events));
  assert.ok(
    errors.every((e) => e.message === HELD),
    JSON.stringify(errors)
  );
  assert.ok(result.events.some((e) => e.t === 'notice' && e.text.endsWith(HELD)));
});

test('a stuck failure scrub is abandoned at its deadline and on close, leaving no remote vault work behind', async (t) => {
  const page = await open(
    t,
    [
      step({ error: `Refused ${MARKERS.turn} one` }),
      step({ error: `Refused ${MARKERS.turn} two` }),
    ],
    MARKERS.turn
  );
  const result = await staged(
    page,
    'stuck failure scrubs',
    async (marker) => {
      const { local, owner, vault, until, failures } = f;
      const ctx = BACKGROUND_CONTEXT;
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const held = () => local.vault.value.held;
      const steady = async () => {
        let last = held();
        let since = Date.now();
        for (;;) {
          await sleep(50);
          const now = held();
          if (now !== last) {
            last = now;
            since = Date.now();
          } else if (Date.now() - since >= 400) return now;
        }
      };
      const request = { agentId: null, since: null, thinking: false };
      const turn = async (text, count) => {
        const sent = await local.control.send({ text, whenBusy: 'followUp', requestId: null }, ctx);
        await local.control.wait(sent.submissionId, ctx);
        await until(() => failures(local).length === count && vault.heldReplies, 'the held error');
      };
      const first = await local.remote.watch(request, ctx);
      await turn('One.', 1);
      const stuck = await steady();
      await sleep(3200);
      const expired = await steady();
      await local.remote.close(first.stream, ctx);
      const afterClose = await steady();
      vault.releaseReplies();
      await until(() => held() === 0, 'the answered scrubs');
      vault.holdReplies(marker);
      const second = await local.remote.watch(request, ctx);
      await turn('Two.', 2);
      const stuckAgain = await steady();
      await local.remote.close(second.stream, ctx);
      const closed = await steady();
      vault.releaseReplies();
      await owner.release();
      return { stuck, expired, afterClose, stuckAgain, closed };
    },
    MARKERS.turn
  );
  assert.equal(result.stuck - result.expired, 1, JSON.stringify(result));
  assert.equal(result.afterClose, result.expired, JSON.stringify(result));
  assert.equal(result.stuckAgain - result.closed, 1, JSON.stringify(result));
});

test('closing a finished prompt stream while its end waits for the vault wakes a pending poll at once', async (t) => {
  const page = await open(t, [step({ error: `Refused ${MARKERS.turn}` })], MARKERS.turn);
  const result = await staged(page, 'a woken poll', async () => {
    const { local, owner, vault, until, failures } = f;
    const ctx = BACKGROUND_CONTEXT;
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const opened = await local.remote.prompt(
      { agentId: null, text: 'Go.', whenBusy: 'followUp', thinking: false },
      ctx
    );
    await until(() => failures(local).length === 1 && vault.heldReplies, 'the held error');
    const early = [];
    for (let i = 0; i < 3; i++)
      early.push(...(await local.remote.next(opened.stream, 200, ctx)).events);
    await sleep(300);
    const started = Date.now();
    const polling = local.remote.next(opened.stream, 10000, ctx);
    await sleep(200);
    await local.remote.close(opened.stream, ctx);
    const polled = await polling;
    const took = Date.now() - started;
    vault.releaseReplies();
    await owner.release();
    return { early, polled, took };
  });
  clean([JSON.stringify(result.early), JSON.stringify(result.polled)]);
  assert.ok(
    !result.early.some((e) => e.t === 'error' || e.t === 'end'),
    JSON.stringify(result.early)
  );
  assert.deepEqual(result.polled, { events: [], done: true });
  assert.ok(result.took < 2000, `the poll took ${result.took} ms`);
});

test('a resumed watch over 65 failed turns gets every error scrubbed when the vault answers at once', async (t) => {
  const count = 65;
  const steps = Array.from({ length: count }, (_, n) =>
    step({ error: `Refused ${MARKERS.turn} ${n}` })
  );
  const page = await open(t, steps, null);
  const result = await staged(
    page,
    'many failed turns',
    async (count) => {
      const { local, owner, until, pump } = f;
      const ctx = BACKGROUND_CONTEXT;
      for (let n = 0; n < count; n++) {
        const sent = await local.control.send(
          { text: `Turn ${n}.`, whenBusy: 'followUp', requestId: null },
          ctx
        );
        await local.control.wait(sent.submissionId, ctx);
      }
      const remote = remoteControl(local);
      let before = null;
      let since;
      for (let page = 0; page < 10 && since === undefined; page++) {
        const got = await remote.history({ before, limit: 200 });
        since = got.events.find((e) => e.t === 'user' && e.text === 'Turn 0.')?.id;
        before = got.before;
      }
      const watched = pump((await remote.watch({ since })).events);
      await until(
        () => watched.seen.filter((e) => e.t === 'error').length === count,
        'every replayed error'
      );
      await watched.stop();
      await watched.done;
      await owner.release();
      return watched.seen.filter((e) => e.t === 'error').map((e) => e.message);
    },
    count
  );
  clean([JSON.stringify(result)]);
  assert.deepEqual(
    result,
    Array.from({ length: count }, (_, n) => `Refused ${ph('turn')} ${n}`)
  );
});

test('a fresh and a resumed watch across two runs, while a scrub is held, send the usual events and busy lines with a fixed sentence for the held error', async (t) => {
  const page = await open(
    t,
    [
      step({ answer: 'Zero.' }),
      step({ error: `Refused ${MARKERS.turn}` }),
      step({ answer: 'Fine.' }),
    ],
    MARKERS.turn
  );
  const result = await staged(page, 'two held runs', async () => {
    const { local, owner, vault, until, pump } = f;
    const ctx = BACKGROUND_CONTEXT;
    const ask = async (text) =>
      local.control.wait(
        (await local.control.send({ text, whenBusy: 'followUp', requestId: null }, ctx))
          .submissionId,
        ctx
      );
    await ask('Start.');
    const remote = remoteControl(local);
    const since = (await remote.history({ before: null })).events.find((e) => e.t === 'user').id;
    const fresh = pump((await remote.watch({ busy: true })).events);
    const resumed = pump((await remote.watch({ since, busy: true })).events);
    await ask('One.');
    await ask('Two.');
    const idle = (s) => s.seen.filter((e) => e.t === 'busy' && !e.busy).length === 2;
    await until(() => idle(fresh) && idle(resumed), 'both idle lines');
    const held = vault.heldReplies;
    vault.releaseReplies();
    for (const s of [fresh, resumed]) {
      await s.stop();
      await s.done;
    }
    await owner.release();
    return { held, fresh: fresh.seen, resumed: resumed.seen };
  });
  assert.ok(result.held > 0, 'the error was still held');
  clean([JSON.stringify(result.fresh), JSON.stringify(result.resumed)]);
  const runs = [
    'busy:true',
    'run:start',
    'user:One.',
    'error:held',
    'error:held',
    'run:end:error',
    'busy:false',
    'busy:true',
    'run:start',
    'user:Two.',
    'text:Fine.',
    'run:end:stop',
    'busy:false',
  ];
  assert.deepEqual(shapeOf(result.fresh), runs);
  assert.deepEqual(shapeOf(result.resumed), ['text:Zero.', ...runs]);
});

test('a remote prompt whose refusal is cancelled while its scrub waits leaves no watch behind', async (t) => {
  const answer = `A long answer ${'word '.repeat(60)}done.`;
  const page = await open(t, [['tps', '20'], step({ answer })], 'is busy');
  const result = await staged(page, 'a cancelled refusal', async () => {
    const { local, owner, vault, until, post, live } = f;
    const ctx = BACKGROUND_CONTEXT;
    await local.control.send({ text: 'Go.', whenBusy: 'followUp', requestId: null }, ctx);
    await until(() => live(local)?.run, 'the busy cone');
    const before = await post({ watches: true });
    const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
    const request = { agentId: null, text: 'Again.', whenBusy: 'reject', thinking: false };
    const prompting = local.remote.prompt(request, context).then(
      (value) => ({ value }),
      (error) => ({ error: String(error?.message ?? error) })
    );
    await until(() => vault.heldReplies, 'the held refusal');
    const during = await post({ watches: true });
    cancel();
    const settled = await prompting;
    await new Promise((resolve) => setTimeout(resolve, 200));
    const after = await post({ watches: true });
    vault.releaseReplies();
    await owner.release();
    return { before, during, after, settled };
  });
  assert.equal(result.during, result.before + 1, 'the prompt attached a watch');
  assert.ok(result.settled.error !== undefined, JSON.stringify(result.settled));
  assert.equal(result.after, result.before, 'the cancelled prompt left its watch attached');
});

test('a value sealed after a failure was shown never reaches a device once the vault version changes', async (t) => {
  const fresh = 'RESEAL-VALUE-1';
  const page = await open(t, [step({ error: `Refused ${MARKERS.turn} ${fresh}` })], null);
  const result = await staged(
    page,
    'a later seal',
    async ({ fresh, sealed }) => {
      const { local, viewer, owner, vault, until, events, failures } = f;
      const cone = (c) => c.monitor.value?.agents?.find((a) => a.id === 'cone');
      await local.control.monitorOpen(null, false, BACKGROUND_CONTEXT);
      await local.prompt('Try.').catch(() => undefined);
      const shown = (c) => failures(c)[0]?.includes(fresh) && cone(c)?.failed?.includes(fresh);
      await until(() => [local, viewer].every(shown), 'the shown failure');
      const version = local.vault.value.version;
      let cut = -1;
      local.vault.subscribe((value) => {
        if (cut < 0 && value.version > version) cut = events.length;
      });
      vault.add(sealed);
      vault.publish({ needed: true, version: vault.version });
      const swapped = (c) =>
        failures(c)[0]?.includes(sealed.placeholder) &&
        cone(c)?.failed?.includes(sealed.placeholder);
      await until(() => cut >= 0 && [local, viewer].every(swapped), 'the new placeholder');
      await owner.release();
      return { cut, after: events.slice(cut), events };
    },
    { fresh, sealed: later('RESEAL', fresh, 772) }
  );
  clean(result.events);
  assert.ok(result.cut > 0 && result.after.length > 0);
  for (const text of result.after) assert.ok(!text.includes('RESEAL-VALUE'), text.slice(0, 300));
});

const collectHelpers = () => {
  window.collect = (service, text) => {
    const ctx = BACKGROUND_CONTEXT;
    const request = { agentId: null, text, whenBusy: 'followUp', thinking: false };
    const opened = service.prompt(request, ctx);
    const ready = opened.then(async (open) => {
      const merged = { events: [], done: false, held: {} };
      for (let i = 0; i < 100 && !merged.events.some((e) => e.t === 'end'); i++) {
        const batch = await service.next(open.stream, 500, ctx);
        for (const [at, event] of Object.entries(batch.held ?? {}))
          merged.held[merged.events.length + Number(at)] = event;
        merged.events.push(...batch.events);
        if (batch.vault) {
          if (merged.vault && JSON.stringify(merged.vault) !== JSON.stringify(batch.vault))
            throw new Error('the vault moved while the batches were read');
          merged.vault = batch.vault;
        }
        merged.done = batch.done;
        if (batch.done) break;
      }
      return merged;
    });
    let given = false;
    const remote = {
      prompt: () => opened,
      async next() {
        if (given) return { events: [], done: true };
        given = true;
        return ready;
      },
      close: async (stream) => service.close(stream, ctx),
    };
    return { opened, ready, remote };
  };
  window.readOne = async (connection) => {
    const prompted = await remoteControl(connection).prompt({ text: 'unused' });
    const iterator = prompted.events[Symbol.asyncIterator]();
    const first = (await iterator.next()).value;
    return {
      first,
      rest: async () => {
        const rest = [];
        for (let next = await iterator.next(); !next.done; next = await iterator.next())
          rest.push(next.value);
        return rest;
      },
    };
  };
};

async function openCollecting(t, steps, hold = null) {
  const page = await open(t, steps, hold);
  await page.evaluate(collectHelpers);
  return page;
}

const heldRun = ['run:start', 'error:held', 'error:held', 'run:end:error', 'end'];

test('failure texts a page still holds for a slow reader are not handed out once the vault version has moved', async (t) => {
  const late = 'LATE-BUFFER-1';
  const page = await openCollecting(t, [step({ error: `Refused ${late}` })]);
  const result = await staged(
    page,
    'a seal while a page holds events',
    async ({ sealed }) => {
      const { local, owner, vault, until } = f;
      const run = window.collect(local.remote, 'Go.');
      const merged = await run.ready;
      const read = await window.readOne({ remote: run.remote, vault: local.vault });
      const version = local.vault.value.version;
      vault.add(sealed);
      vault.publish({ needed: true, version: vault.version });
      await until(() => local.vault.value.version > version, 'the newer vault version');
      const rest = await read.rest();
      await owner.release();
      return { stamped: Boolean(merged.vault), first: read.first, rest };
    },
    { sealed: later('BUFFER', late, 776) }
  );
  assert.equal(result.stamped, true);
  clean([JSON.stringify(result.rest)], ['LATE-BUFFER']);
  assert.deepEqual(result.first, { t: 'user', id: result.first.id, text: 'Go.', delivered: 'run' });
  assert.deepEqual(shapeOf(result.rest), heldRun);
  assert.deepEqual(result.rest.at(-1), { t: 'end', reason: 'error', message: HELD });
});

test('a page hands out the held form of a buffered failure text while its vault replica is absent, failed or closed, and the text once it is live again', async (t) => {
  const steps = [1, 2, 3, 4].map((n) => step({ error: `Refused ${MARKERS.turn} ${n}` }));
  const page = await openCollecting(t, steps);
  const result = await staged(page, 'buffered texts without a live vault', async () => {
    const { local, owner, until } = f;
    const ctx = BACKGROUND_CONTEXT;
    const value = (v) => ({ kind: 'value', value: v, ops: [['r', v]], retired: false });
    const collected = async (text) => {
      const run = window.collect(local.remote, text);
      await run.ready;
      return run;
    };
    const one = await collected('One.');
    const bare = await window.readOne({ remote: one.remote });
    const out = { bare: [bare.first, ...(await bare.rest())] };
    let watch;
    const member = {
      value: local.vault.value,
      watch: async () => {
        watch = new ChordWatch(
          local.vault.value,
          () => undefined,
          () => undefined
        );
        return watch;
      },
    };
    const shown = vaultReplica(member, ctx).state;
    await until(() => shown.live, 'the live replica');
    const two = await collected('Two.');
    const failing = await window.readOne({ remote: two.remote, vault: shown });
    watch.fail(new Error('the binding was lost'), ctx);
    await until(() => !shown.live, 'the failed replica');
    out.failed = [failing.first, ...(await failing.rest())];
    const three = await collected('Three.');
    watch.advance(value(local.vault.value), ctx);
    await until(() => shown.live, 'the recovered replica');
    const recovered = await window.readOne({ remote: three.remote, vault: shown });
    out.recovered = [recovered.first, ...(await recovered.rest())];
    const four = await collected('Four.');
    const closing = await window.readOne({ remote: four.remote, vault: local.vault });
    await local.close();
    out.closed = [closing.first, ...(await closing.rest())];
    await owner.release();
    return out;
  });
  for (const name of ['bare', 'failed', 'closed']) {
    const seen = result[name];
    clean([JSON.stringify(seen)]);
    assert.equal(seen[0].t, 'user', name);
    assert.deepEqual(shapeOf(seen.slice(1)), heldRun, name);
  }
  const refused = `Refused ${ph('turn')} 3`;
  assert.deepEqual(shapeOf(result.recovered.slice(1)), [
    'run:start',
    `error:${refused}`,
    `error:${refused}`,
    'run:end:error',
    'end',
  ]);
  assert.deepEqual(result.recovered.at(-1), { t: 'end', reason: 'error', message: refused });
});

test('a failed tool result sealed after it was written reaches no device, paged entry, remote history or watch with the value, its notes or details', async (t) => {
  const fresh = 'TOOL-VALUE-1';
  const ph = proxyId(777);
  const shown = `Broken ${ph} here\nsecond line`;
  const note = { severity: 'error', message: `Noted ${ph}` };
  const want = {
    shown,
    stored: {
      content: [
        { type: 'text', text: shown },
        { type: 'text', text: '' },
        { type: 'text', text: `<harness>\n[error] Noted ${ph}\n</harness>` },
      ],
      details: {
        ran: { programs: [{ name: ph, status: 1 }], ms: 1, intent: `Intent ${ph}` },
        patch: `patch ${ph}`,
      },
      data: { diagnostics: [note] },
    },
    card: { output: shown, notes: [{ severity: 'error', text: `Noted ${ph}` }] },
    events: [[false, `Broken ${ph} here`]],
  };
  const failing = {
    output: ['Broken TOOL-', 'VALUE-1 here\nsecond line'],
    diagnostic: { code: `code ${fresh}`, message: `Noted ${fresh}` },
    details: {
      ran: { programs: [{ name: fresh, status: 1 }], ms: 1, intent: `Intent ${fresh}` },
      patch: `patch ${fresh}`,
      extra: `extra ${fresh}`,
    },
  };
  const page = await open(
    t,
    [['fail', JSON.stringify(failing)], step({ tool: 'fail_tool' }), step({ answer: 'Done.' })],
    null
  );
  const result = await staged(
    page,
    'a failed tool result sealed later',
    async ({ sealed, want }) => {
      const { local, viewer, owner, vault, until, events, record, pump } = f;
      const ctx = BACKGROUND_CONTEXT;
      const json = (value) =>
        JSON.stringify(value, (_, v) =>
          v && typeof v === 'object' && !Array.isArray(v)
            ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
            : v
        );
      const same = (value, expected) => json(value) === json(expected);
      const seat = { id: 'seat-t', label: 'Tess' };
      await local.control.guestOpen(
        { ...seat, agentId: 'cone', expiresAt: null, gates: { messages: 'off', tools: 'user' } },
        ctx
      );
      const guest = await connectGuest(await owner.port({ guest: seat }));
      record(guest.transcript);
      const all = [local, viewer, guest];
      const entry = (c) =>
        (c.transcript.value?.entries ?? []).find((e) => e.kind === 'pi.tool-result');
      const result = (c) => entry(c)?.model[0].content[0]?.text;
      const stored = (c) => {
        const found = entry(c);
        if (!found) return null;
        const { model, data } = found;
        return { content: model[0].content, details: model[0].details, data };
      };
      const { agent } = createAgentModel(viewer);
      await agent.ready();
      const card = () =>
        agent
          .messages()
          .flatMap((m) => m.parts ?? [])
          .find((p) => p.type === 'tool')?.tool;
      const sent = await local.control.send(
        { text: 'Go.', whenBusy: 'followUp', requestId: null },
        ctx
      );
      await local.control.wait(sent.submissionId, ctx);
      await until(
        () => all.every((c) => JSON.stringify(entry(c) ?? '').includes('VALUE-1 here')),
        'the shown tool result'
      );
      const version = local.vault.value.version;
      let cut = -1;
      local.vault.subscribe((value) => {
        if (cut < 0 && value.version > version) cut = events.length;
      });
      vault.add(sealed);
      vault.publish({ needed: true, version: vault.version });
      await until(() => local.vault.value.version > version, 'the newer vault version');
      const settled = (check) =>
        Promise.race([
          until(check, 'the new placeholder'),
          new Promise((r) => setTimeout(r, 3000)),
        ]);
      await settled(
        () =>
          all.every((c) => result(c) === want.shown) &&
          [local, viewer].every((c) => same(stored(c), want.stored))
      );
      await settled(() => same({ output: card()?.output, notes: card()?.notes }, want.card));
      const remote = remoteControl(local);
      const history = await remote.history({ before: null, limit: 50 });
      const since = history.events.find((e) => e.t === 'user').id;
      const watched = pump((await remote.watch({ since })).events);
      const results = (seen) =>
        seen.filter((e) => e.t === 'tool-result').map((e) => [e.ok, e.summary]);
      await settled(() => same(results(watched.seen), want.events));
      await watched.stop();
      await watched.done;
      const paged = await viewer.control.entries({ agentId: null, limit: 50 }, ctx);
      const out = {
        cut,
        after: events.slice(cut),
        shown: all.map(result),
        stored: [local, viewer].map(stored),
        card: { output: card().output, notes: card().notes },
        history: history.events.filter((e) => e.t === 'tool-result'),
        watched: watched.seen.filter((e) => e.t === 'tool-result'),
        paged: paged.entries.find((e) => e.kind === 'pi.tool-result'),
      };
      await guest.close();
      await owner.release();
      return out;
    },
    { sealed: later('TOOLVALUE', fresh, 777), want }
  );
  assert.ok(result.cut > 0 && result.after.length > 0);
  for (const text of result.after) assert.ok(!text.includes(fresh), text.slice(0, 300));
  clean(
    [result.history, result.watched, result.paged, result.card].map((x) => JSON.stringify(x)),
    [fresh]
  );
  assert.deepEqual(result.shown, [shown, shown, shown]);
  assert.deepEqual(result.stored, [want.stored, want.stored]);
  assert.deepEqual(result.paged.model[0].content, want.stored.content);
  assert.deepEqual(result.paged.data, want.stored.data);
  assert.deepEqual(result.card, want.card);
  for (const events of [result.history, result.watched])
    assert.deepEqual(
      events.map((e) => [e.ok, e.summary]),
      want.events
    );
});

test('an image in a failed tool result keeps its index on every surface, so its full image is found live and paged', async (t) => {
  const failing = { output: ['Shot ', 'failed'], image: 70000 };
  const page = await open(
    t,
    [['fail', JSON.stringify(failing)], step({ tool: 'fail_tool' }), step({ answer: 'Done.' })],
    null
  );
  const result = await staged(
    page,
    'an image in a failed result',
    async (size) => {
      const { local, viewer, owner, until } = f;
      const image = 'A'.repeat(size);
      const ctx = BACKGROUND_CONTEXT;
      const sent = await local.control.send(
        { text: 'Go.', whenBusy: 'followUp', requestId: null },
        ctx
      );
      await local.control.wait(sent.submissionId, ctx);
      const failed = (entries) => entries.find((e) => e.kind === 'pi.tool-result');
      const at = (entry) => entry.model[0].content.findIndex((p) => p.type === 'image');
      const shown = {
        owner: () => failed(local.transcript.value?.entries ?? []),
        viewer: () => failed(viewer.transcript.value?.entries ?? []),
        views: () => failed(viewer.views.value?.cone?.entries ?? []),
      };
      await until(
        () =>
          Object.values(shown).every((read) => read()?.model[0].content[0]?.text === 'Shot failed'),
        'the shown result'
      );
      const paged = failed(
        (await viewer.control.entries({ agentId: null, limit: 50 }, ctx)).entries
      );
      const surfaces = [
        ['owner', local, shown.owner()],
        ['viewer', viewer, shown.viewer()],
        ['views', viewer, shown.views()],
        ['paged', viewer, paged],
      ];
      const out = {};
      for (const [name, seat, entry] of surfaces) {
        const part = at(entry);
        const full = await seat.control.image({ entry: entry.id, message: 0, part }, ctx);
        out[name] = {
          part,
          found: full.data === image,
          texts: entry.model[0].content.map((p) => (p.type === 'text' ? p.text : p.type)),
        };
      }
      await owner.release();
      return out;
    },
    failing.image
  );
  for (const name of ['owner', 'viewer', 'views', 'paged'])
    assert.deepEqual(
      result[name],
      { part: 2, found: true, texts: ['Shot failed', '', 'image'] },
      name
    );
});

test("a guest's proposals, the asked and delivered copies of their texts and the owner's denial reason are scrubbed, masked and scrubbed again when a value is sealed later", async (t) => {
  const fresh = 'REASON-VALUE-1';
  const said = 'TEXT-VALUE-1';
  const denied = `No ${proxyId(779)} or ${fresh}`;
  const decided = [
    ['approved', `Please ${proxyId(779)} and ${proxyId(780)}`, null],
    ['rejected', 'Second', `No ${proxyId(779)} or ${proxyId(778)}`],
  ];
  const page = await open(t, [step({ answer: 'Sure.' })], null);
  const result = await staged(
    page,
    'a delivered and a denied proposal',
    async ({ fresh, said, sealed, spoken, early, denied, decided }) => {
      const { local, viewer, owner, vault, until, events, record, answers } = f;
      const ctx = BACKGROUND_CONTEXT;
      const seat = { id: 'seat-r', label: 'Rae' };
      await local.control.guestOpen(
        { ...seat, agentId: 'cone', expiresAt: null, gates: { messages: 'user', tools: 'user' } },
        ctx
      );
      const guest = await connectGuest(await owner.port({ guest: seat }));
      record(guest.transcript, guest.proposals);
      vault.add(early);
      vault.publish({ needed: true, version: vault.version });
      const pending = () =>
        local.approvals.value.find((i) => i.kind === 'guest-message' && i.state === 'pending');
      await guest.propose({ text: `Please ${early.value} and ${said}`, requestId: 'p1' });
      await until(pending, 'the first review');
      await local.control.decide(pending().id, 'once', null, ctx);
      await until(() => answers(local).length === 1, 'the delivered proposal');
      await guest.propose({ text: 'Second', requestId: 'p2' });
      await until(pending, 'the second review');
      await local.control.decide(pending().id, 'deny', `No ${early.value} or ${fresh}`, ctx);
      const rows = () => guest.proposals.value;
      const kinds = ['slicc.guest-asked', 'slicc.guest-input'];
      const copies = (c) =>
        (c.transcript.value?.entries ?? []).filter((e) => kinds.includes(e.kind));
      await until(
        () =>
          rows()[1]?.reason === denied &&
          [local, viewer].every(
            (c) =>
              copies(c).length === 3 &&
              copies(c).every((e) => !JSON.stringify(e).includes('waiting for the vault'))
          ) &&
          copies(guest).length === 1 &&
          JSON.stringify(copies(viewer)).includes(said),
        'the shown proposals'
      );
      const before = { rows: rows(), copies: copies(viewer) };
      const version = local.vault.value.version;
      const cut = events.length;
      vault.add(sealed);
      vault.add(spoken);
      vault.publish({ needed: true, version: vault.version });
      await until(() => local.vault.value.version > version, 'the newer vault version');
      const scrubbed = () =>
        JSON.stringify(rows().map((row) => [row.state, row.text, row.reason])) ===
          JSON.stringify(decided) &&
        [local, viewer, guest].every((c) => {
          const shown = JSON.stringify(copies(c));
          return shown.includes(spoken.placeholder) && !shown.includes(said);
        });
      await Promise.race([
        until(scrubbed, 'the new placeholders'),
        new Promise((r) => setTimeout(r, 3000)),
      ]);
      const out = {
        before,
        after: events.slice(cut),
        rows: rows(),
        copies: [local, viewer, guest].map(copies),
        events,
      };
      await guest.close();
      await owner.release();
      return out;
    },
    {
      fresh,
      said,
      sealed: later('REASONVALUE', fresh, 778),
      spoken: later('TEXTVALUE', said, 780),
      early: later('EARLYREASON', 'EARLY-REASON-1', 779),
      denied,
      decided,
    }
  );
  clean(result.events, ['EARLY-REASON-1']);
  assert.equal(result.before.rows[1].reason, denied);
  assert.ok(JSON.stringify(result.before.copies).includes(said));
  for (const text of result.after)
    for (const value of [fresh, said]) assert.ok(!text.includes(value), text.slice(0, 300));
  assert.deepEqual(
    result.rows.map((row) => [row.state, row.text, row.reason]),
    decided
  );
  for (const copies of result.copies)
    assert.ok(!JSON.stringify(copies).includes(said), JSON.stringify(copies).slice(0, 300));
});

test("a guest's proposal list shows a decision at once while its texts still wait for the vault", async (t) => {
  const page = await open(t, [], null);
  const result = await staged(
    page,
    'a decision during a held scrub',
    async (dummy) => {
      const { local, owner, vault, until } = f;
      const ctx = BACKGROUND_CONTEXT;
      const seat = { id: 'seat-h', label: 'Hal' };
      await local.control.guestOpen(
        { ...seat, agentId: 'cone', expiresAt: null, gates: { messages: 'user', tools: 'user' } },
        ctx
      );
      const guest = await connectGuest(await owner.port({ guest: seat }));
      await guest.propose({ text: 'Held proposal one', requestId: 'h1' });
      const pending = () =>
        local.approvals.value.find((i) => i.kind === 'guest-message' && i.state === 'pending');
      await until(
        () => pending() && guest.proposals.value[0]?.text === 'Held proposal one',
        'the review'
      );
      const id = pending().id;
      vault.holdReplies('Held proposal');
      const version = local.vault.value.version;
      vault.add(dummy);
      vault.publish({ needed: true, version: vault.version });
      await until(
        () =>
          local.vault.value.version > version &&
          vault.heldReplies &&
          guest.proposals.value[0]?.text === 'waiting for the vault',
        'the held text'
      );
      const masked = guest.proposals.value[0];
      await local.control.decide(id, 'deny', 'Nope', ctx);
      await Promise.race([
        until(() => guest.proposals.value[0]?.state === 'rejected', 'the decision'),
        new Promise((r) => setTimeout(r, 3000)),
      ]);
      const decided = guest.proposals.value[0];
      const held = vault.heldReplies;
      vault.releaseReplies();
      await until(
        () =>
          guest.proposals.value[0]?.text === 'Held proposal one' &&
          guest.proposals.value[0]?.reason === 'Nope',
        'the text'
      );
      const out = { masked, decided, held, last: guest.proposals.value[0] };
      await guest.close();
      await owner.release();
      return out;
    },
    later('HOLDDUMMY', 'UNUSED-HOLD-1', 781)
  );
  assert.equal(result.masked.text, 'waiting for the vault');
  assert.ok(result.held > 0);
  assert.deepEqual(
    [result.decided.state, result.decided.text],
    ['rejected', 'waiting for the vault']
  );
  assert.ok(['Nope', 'waiting for the vault'].includes(result.decided.reason));
  assert.ok(result.decided.decidedAt > 0);
  assert.deepEqual([result.last.state, result.last.reason], ['rejected', 'Nope']);
});

test("an owner sees a guest's asked notice as waiting for the vault while its texts are scrubbed, never with an empty name or message", async (t) => {
  const page = await open(t, [], null);
  const result = await staged(
    page,
    'a masked asked notice',
    async (dummy) => {
      const { local, owner, vault, until } = f;
      const ctx = BACKGROUND_CONTEXT;
      const seat = { id: 'seat-m', label: 'Mia' };
      await local.control.guestOpen(
        { ...seat, agentId: 'cone', expiresAt: null, gates: { messages: 'user', tools: 'user' } },
        ctx
      );
      const guest = await connectGuest(await owner.port({ guest: seat }));
      const { agent } = createAgentModel(local);
      await agent.ready();
      const asked = () =>
        agent
          .messages('cone')
          .filter((m) => m.role === 'system' && / asked “/.test(m.text))
          .map((m) => m.text);
      await guest.propose({ text: 'Mia says hello', requestId: 'm1' });
      await until(
        () => asked()[0] === 'Mia asked “Mia says hello”, awaiting approval',
        'the asked notice'
      );
      const first = asked()[0];
      const seen = [];
      const look = () => seen.push(...asked());
      agent.on('messages', look);
      agent.on('message', look);
      vault.holdReplies('Mia');
      vault.add(dummy);
      vault.publish({ needed: true, version: vault.version });
      await until(
        () =>
          vault.heldReplies &&
          asked()[0] === 'waiting for the vault asked “waiting for the vault”, awaiting approval',
        'the held asked notice'
      );
      const held = asked()[0];
      vault.releaseReplies();
      await until(() => asked()[0] === first, 'the scrubbed asked notice');
      const out = { first, held, shown: asked()[0], seen };
      await guest.close();
      await owner.release();
      return out;
    },
    later('ASKDUMMY', 'UNUSED-ASK-1', 818)
  );
  assert.equal(result.first, 'Mia asked “Mia says hello”, awaiting approval');
  assert.equal(
    result.held,
    'waiting for the vault asked “waiting for the vault”, awaiting approval'
  );
  assert.equal(result.shown, result.first);
  assert.ok(
    result.seen.every((line) => !line.startsWith(' asked') && !line.includes('“”')),
    JSON.stringify(result.seen)
  );
});

test('with no secret sealed, failure texts and guest copies are shown at once, never empty or waiting, and the first seal masks them before the placeholder', async (t) => {
  const fresh = 'FIRST-SEAL-1';
  const page = await open(
    t,
    [['slow-scrub', '400'], step({ error: `Refused ${fresh}` }), step({ answer: 'Hi, Pia.' })],
    null,
    []
  );
  const result = await staged(
    page,
    'a first seal',
    async ({ fresh, sealed }) => {
      const { local, viewer, owner, vault, until, events, failures, answers } = f;
      const ctx = BACKGROUND_CONTEXT;
      await until(() => local.vault.value.needed === false, 'a vault that needs no scrubbing');
      const seat = { id: 'seat-p', label: 'Pia' };
      await local.control.guestOpen(
        { ...seat, agentId: 'cone', expiresAt: null, gates: { messages: 'user', tools: 'user' } },
        ctx
      );
      const guest = await connectGuest(await owner.port({ guest: seat }));
      const kinds = ['slicc.guest-asked', 'slicc.guest-input'];
      const copies = (c) =>
        JSON.stringify((c.transcript.value?.entries ?? []).filter((e) => kinds.includes(e.kind)));
      const failed = [];
      const guestSeen = [];
      const look = () => {
        failed.push(failures(viewer)[0] ?? null);
        guestSeen.push(copies(local), copies(viewer), copies(guest));
        guestSeen.push(JSON.stringify(guest.proposals.value ?? []));
      };
      for (const state of [viewer.transcript, local.transcript, guest.transcript, guest.proposals])
        state.subscribe(look);
      await local.prompt('Try.').catch(() => undefined);
      await until(() => failures(local).length === 1, 'the failure');
      await guest.propose({ text: 'Pia says hi', requestId: 'p1' });
      const pending = () =>
        local.approvals.value.find((i) => i.kind === 'guest-message' && i.state === 'pending');
      await until(pending, 'the review');
      await local.control.decide(pending().id, 'once', null, ctx);
      await until(() => answers(local).length === 2, 'the delivered proposal');
      await new Promise((resolve) => setTimeout(resolve, 500));
      const cut = events.length;
      const plainSeen = guestSeen.length;
      vault.holdReplies(fresh);
      vault.add(sealed);
      vault.publish({ needed: true, version: vault.version });
      await until(
        () =>
          local.vault.value.needed === true &&
          vault.heldReplies &&
          [local, viewer].every((c) => failures(c)[0] === ''),
        'the held first scrub'
      );
      vault.releaseReplies();
      await until(
        () => [local, viewer].every((c) => failures(c)[0]?.includes(sealed.placeholder)),
        'the placeholder'
      );
      const out = {
        failed: failed.filter((text) => text !== null),
        guestSeen: guestSeen.slice(0, plainSeen),
        delivered: guestSeen[plainSeen - 3],
        after: events.slice(cut),
      };
      await guest.close();
      await owner.release();
      return out;
    },
    { fresh, sealed: later('FIRSTSEAL', fresh, 819) }
  );
  const plain = `Refused ${fresh}`;
  const before = result.failed.slice(0, result.failed.indexOf(plain) + 1);
  assert.equal(before.at(-1), plain, JSON.stringify(result.failed.slice(0, 5)));
  assert.deepEqual(
    before.filter((text) => text !== plain),
    [],
    'a viewer snapshot showed the failure empty before its text'
  );
  assert.ok(result.delivered.includes('Pia says hi'));
  for (const text of result.guestSeen)
    assert.ok(!text.includes('waiting for the vault'), text.slice(0, 300));
  assert.ok(result.after.length > 0);
  for (const text of result.after) assert.ok(!text.includes(fresh), text.slice(0, 300));
});
