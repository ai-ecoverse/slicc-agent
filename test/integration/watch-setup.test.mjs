import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());
const step = (fields) => ['step', JSON.stringify(fields)];
const helpers = () => {
  window.pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  window.behindGap = async (finish) => {
    const { remote, owner, until, within, post, pump, ask, send, ended, idle } = s;
    await ask('One.');
    const reference = pump((await remote.watch({ busy: true })).events);
    await post({ hold: 'snapshots' });
    const opening = remote.watch({ busy: true });
    await until(async () => (await post({ held: 'snapshot' })) >= 1, 'the held busy snapshot');
    await send('Two.');
    await until(
      () => reference.seen.some((e) => e.t === 'run' && e.state === 'start'),
      'the run start'
    );
    await post({ bulk: 120 });
    await until(() => ended(reference.seen) && idle(reference.seen), 'the reference idle');
    await post({ hold: 'entries' });
    await post({ release: 'snapshots' });
    const opened = pump((await opening).events);
    await until(async () => (await post({ held: 'entries' })) >= 1, 'the held gap read');
    await post(finish);
    const finished = await within(
      3000,
      opened.done.then(() => 'done')
    );
    const before = [...opened.seen];
    await post({ release: 'entries' });
    await window.pause(500);
    const rejections = await post({ rejections: true });
    await owner.release();
    return { finished, before, after: opened.seen, rejections };
  };
  window.startSetup = async (query) => {
    await import('/dist-test/page.js');
    const { fakeVault } = await import('/dist-test/scrub-receipts.js');
    const vault = fakeVault([]);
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
    const local = await owner.connect();
    const remote = remoteControl(local);
    const ctx = BACKGROUND_CONTEXT;
    const listening = new Set();
    const heard = (look) => {
      listening.add(look);
      return () => listening.delete(look);
    };
    const until = (check, what) => when([changed, heard, every(50)], check, what);
    const within = (ms, waiting) =>
      Promise.race([waiting, new Promise((resolve) => setTimeout(() => resolve('pending'), ms))]);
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
          for (const look of listening) look();
        }
      })();
      return { seen, done, stop: () => iterator.return() };
    };
    const send = (text) => local.control.send({ text, whenBusy: 'followUp', requestId: null }, ctx);
    const ask = async (text) => local.control.wait((await send(text)).submissionId, ctx);
    const userId = async (text) => {
      let before = null;
      for (let page = 0; page < 20; page++) {
        const got = await remote.history({ before, limit: 200 });
        const found = got.events.find((e) => e.t === 'user' && e.text === text);
        if (found) return found.id;
        if (!got.more) return undefined;
        before = got.before;
      }
      return undefined;
    };
    const ended = (seen, count = 1) =>
      seen.filter((e) => e.t === 'run' && e.state === 'end').length >= count;
    const idle = (seen) => seen.filter((e) => e.t === 'busy').at(-1)?.busy === false;
    const paged = async (text) => {
      await ask(text);
      await post({ bulk: 60 });
      return userId(text);
    };
    return { local, remote, owner, ctx, until, within, post, pump, send, ask, ended, idle, paged };
  };
};
async function open(t, query) {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  await staged(
    page,
    'the setup worker',
    async (query) => {
      window.s = await window.startSetup(query);
    },
    query
  );
  return page;
}
const shape = (events) =>
  events
    .filter((e) => e.t !== 'notice' || !e.text.includes('vault'))
    .reduce((all, e) => {
      const last = all.at(-1);
      if (e.t === 'text' && last?.t === 'text' && last.id === e.id)
        all[all.length - 1] = { ...last, delta: last.delta + e.delta };
      else all.push(e);
      return all;
    }, [])
    .map((e) => {
      if (e.t === 'busy') return `busy:${e.busy}${e.why ? `:${e.why.join(',')}` : ''}`;
      if (e.t === 'run') return `run:${e.state}${e.reason ? `:${e.reason}` : ''}`;
      if (e.t === 'text') return `text:${e.delta}`;
      if (e.t === 'user') return `user:${e.text}`;
      if (e.t === 'notice') return `notice:${e.text}`;
      if (e.t === 'error') return `error:${e.id.startsWith('run-') ? 'run:' : ''}${e.message}`;
      return e.t;
    });

test('a run while a resumed watch pages back for its history reaches the watch with its run and busy lines, with and without busy', async (t) => {
  const page = await open(t, [step({ answer: 'One.' }), step({ answer: 'Two.' })]);
  const result = await staged(page, 'a run during a held recall', async () => {
    const { remote, owner, until, within, post, pump, ask, ended, idle, paged } = s;
    const since = await paged('One.');
    const reference = pump((await remote.watch({ busy: true })).events);
    await post({ hold: 'entries' });
    const openings = [remote.watch({ since, busy: true }), remote.watch({ since })];
    await until(async () => (await post({ held: 'entries' })) >= 2, 'both held recalls');
    await ask('Two.');
    await until(() => ended(reference.seen) && idle(reference.seen), 'the reference idle');
    await post({ release: 'entries' });
    const [busy, plain] = (await Promise.all(openings)).map((opened) => pump(opened.events));
    await within(
      5000,
      until(() => ended(busy.seen) && idle(busy.seen) && ended(plain.seen), 'both opened watches')
    );
    await window.pause(300);
    for (const watched of [reference, busy, plain]) {
      await watched.stop();
      await watched.done;
    }
    await owner.release();
    return { reference: reference.seen, busy: busy.seen, plain: plain.seen };
  });
  const run = ['run:start', 'user:Two.', 'text:Two.', 'run:end:stop'];
  assert.deepEqual(shape(result.reference), ['busy:true:cone', ...run, 'busy:false']);
  assert.deepEqual(shape(result.busy), ['text:One.', 'busy:true:cone', ...run, 'busy:false']);
  assert.deepEqual(shape(result.plain), ['text:One.', ...run]);
});

test('a failed run that retries, compacts and fails while a resumed watch pages back keeps its retry and compacting notices and its run failure', async (t) => {
  const page = await open(t, [
    ['compact', ''],
    ['delay', '300'],
    ['fail', JSON.stringify({ output: ['The tool failed.'] })],
    step({ answer: 'One.' }),
    step({ answer: 'Summary.' }),
    step({ error: 'overloaded now' }),
    step({ tool: 'fail_tool' }),
    step({ error: 'Summary refused now' }),
  ]);
  const result = await staged(page, 'a failed run during a held recall', async () => {
    const { remote, owner, until, within, post, pump, ask, ended, idle, paged } = s;
    const since = await paged('One.');
    const reference = pump((await remote.watch({ busy: true })).events);
    await post({ hold: 'entries' });
    const opening = remote.watch({ since, busy: true });
    await until(async () => (await post({ held: 'entries' })) >= 1, 'the held recall');
    await ask('Two.');
    await until(() => ended(reference.seen) && idle(reference.seen), 'the reference idle');
    await post({ release: 'entries' });
    const opened = pump((await opening).events);
    await within(
      5000,
      until(() => ended(opened.seen) && idle(opened.seen), 'the opened watch')
    );
    await window.pause(300);
    for (const watched of [reference, opened]) {
      await watched.stop();
      await watched.done;
    }
    await owner.release();
    return { reference: reference.seen, opened: opened.seen };
  });
  for (const seen of [result.reference, result.opened]) {
    const lines = shape(seen);
    const at = (line) => lines.findIndex((each) => each.startsWith(line));
    const failure = 'error:run:Compaction failed: Summarization failed: Summary refused now';
    assert.ok(at('busy:true') >= 0 && at('busy:true') < at('run:start'), JSON.stringify(lines));
    assert.ok(at('notice:compacting') > at('run:start'), JSON.stringify(lines));
    assert.ok(at('notice:retrying (attempt 1): overloaded now') > at('notice:compacting'));
    assert.ok(at('tool-result') > at('notice:retrying'), JSON.stringify(lines));
    assert.deepEqual(lines.slice(-3), [failure, 'run:end:error', 'busy:false']);
    assert.match(seen.findLast((e) => e.t === 'error').id, /^run-\d+$/);
  }
});

test('a watch whose source ends while it pages back for its history answers, then ends once after its replay', async (t) => {
  const page = await open(t, [step({ answer: 'One.' })]);
  const result = await staged(page, 'a source ending during a held recall', async () => {
    const { remote, owner, until, within, post, pump, paged } = s;
    const since = await paged('One.');
    const before = await post({ attached: true });
    await post({ hold: 'entries' });
    const opening = remote.watch({ since, busy: true });
    await until(async () => (await post({ held: 'entries' })) >= 1, 'the held recall');
    await post({ endWatch: true });
    await window.pause(100);
    await post({ release: 'entries' });
    const opened = pump((await opening).events);
    const finished = await within(
      3000,
      opened.done.then(() => 'done')
    );
    await window.pause(300);
    const after = await post({ attached: true });
    const rejections = await post({ rejections: true });
    await owner.release();
    return { finished, seen: opened.seen, before, after, rejections };
  });
  assert.equal(result.finished, 'done');
  assert.deepEqual(shape(result.seen), ['text:One.', 'end']);
  assert.deepEqual(result.seen.at(-1), { t: 'end', reason: 'error', message: 'Watch is stopped' });
  assert.deepEqual(result.after, result.before);
  assert.deepEqual(result.rejections, []);
});

test('a watch whose source ends at any point around its answer ends its stream exactly once', async (t) => {
  const page = await open(t, []);
  const result = await staged(page, 'sources ending around the answer', async () => {
    const { remote, owner, within, post, pump } = s;
    const outcomes = [];
    for (let depth = 0; depth < 16; depth++) {
      await post({ endAt: depth });
      const outcome = await remote.watch({ busy: true }).then(
        async (opened) => {
          const watched = pump(opened.events);
          const finished = await within(
            3000,
            watched.done.then(() => 'done')
          );
          return { finished, seen: watched.seen };
        },
        (error) => ({ refused: error.message })
      );
      outcomes.push(outcome);
    }
    const rejections = await post({ rejections: true });
    await owner.release();
    return { outcomes, rejections };
  });
  for (const outcome of result.outcomes) {
    assert.equal(outcome.refused, undefined, JSON.stringify(outcome));
    assert.equal(outcome.finished, 'done', JSON.stringify(outcome));
    assert.deepEqual(outcome.seen, [{ t: 'end', reason: 'error', message: 'Watch is stopped' }]);
  }
  assert.deepEqual(result.rejections, []);
});

test('the idle line of a run a watch buffered while it opened waits for the events still behind a slow gap read', async (t) => {
  const answer = `Streamed ${'word '.repeat(30)}done.`;
  const page = await open(t, [['tps', '25'], step({ answer: 'One.' }), step({ answer })]);
  const result = await staged(page, 'a gap read behind a buffered run', async () => {
    const { remote, owner, until, within, post, pump, ask, send, ended, idle } = s;
    await ask('One.');
    const reference = pump((await remote.watch({ busy: true })).events);
    await post({ hold: 'snapshots' });
    const opening = remote.watch({ busy: true });
    await until(async () => (await post({ held: 'snapshot' })) >= 1, 'the held busy snapshot');
    await send('Two.');
    await until(
      () => reference.seen.some((e) => e.t === 'run' && e.state === 'start'),
      'the run start'
    );
    await post({ bulk: 120 });
    await until(() => ended(reference.seen) && idle(reference.seen), 'the reference idle');
    await post({ hold: 'entries' });
    await post({ release: 'snapshots' });
    const opened = pump((await opening).events);
    await until(async () => (await post({ held: 'entries' })) >= 1, 'the held gap read');
    await window.pause(400);
    await post({ release: 'entries' });
    await within(
      5000,
      until(() => ended(opened.seen) && idle(opened.seen), 'the mapped run')
    );
    await window.pause(300);
    for (const watched of [reference, opened]) {
      await watched.stop();
      await watched.done;
    }
    await owner.release();
    return { opened: opened.seen };
  });
  assert.deepEqual(shape(result.opened), [
    'busy:true:cone',
    'run:start',
    'user:Two.',
    `text:${answer}`,
    'run:end:stop',
    'busy:false',
  ]);
});

test('a busy change after a watch answers goes out while the watch still maps what it buffered, and its idle line after', async (t) => {
  const page = await open(t, [step({ answer: 'One.' })]);
  const result = await staged(page, 'a lick behind a slow gap read', async () => {
    const { remote, owner, until, within, post, pump, ask, idle } = s;
    await ask('One.');
    await post({ hold: 'snapshots' });
    const opening = remote.watch({ busy: true });
    await until(async () => (await post({ held: 'snapshot' })) >= 1, 'the held busy snapshot');
    await post({ bulk: 120 });
    await post({ hold: 'entries' });
    await post({ release: 'snapshots' });
    const opened = await opening;
    const watched = pump(opened.events);
    await until(async () => (await post({ held: 'entries' })) >= 1, 'the held gap read');
    await post({ lick: 'set' });
    await within(
      3000,
      until(() => watched.seen.some((e) => e.t === 'busy'), 'the busy line')
    );
    const set = [...watched.seen];
    await window.pause(300);
    await post({ lick: 'clear' });
    await window.pause(300);
    const cleared = [...watched.seen];
    await post({ release: 'entries' });
    await within(
      3000,
      until(() => idle(watched.seen), 'the idle line')
    );
    await watched.stop();
    await watched.done;
    await owner.release();
    return { busy: opened.busy, set, cleared, seen: watched.seen };
  });
  assert.equal(result.busy, false);
  assert.deepEqual(shape(result.set), ['busy:true:pending-lick']);
  assert.deepEqual(shape(result.cleared), ['busy:true:pending-lick']);
  assert.deepEqual(shape(result.seen), ['busy:true:pending-lick', 'busy:false']);
});

const endedAtOnce = (result) => {
  assert.equal(result.finished, 'done', JSON.stringify(result.before));
  assert.deepEqual(result.after, result.before, 'events came after the end');
  const lines = shape(result.before);
  assert.deepEqual(lines.slice(0, 3), ['busy:true:cone', 'run:start', 'user:Two.']);
  assert.equal(lines.includes('run:end:stop'), false, JSON.stringify(lines));
  assert.deepEqual(
    result.before.filter((e) => e.t === 'end'),
    [{ t: 'end', reason: 'error', message: 'Watch is stopped' }]
  );
  assert.equal(result.before.at(-1).t, 'end');
};

test('an idle interval that falls wholly inside a watch catching up may be left out, and the last line then matches the state', async (t) => {
  const page = await open(t, [step({ answer: 'One.' })]);
  const result = await staged(
    page,
    'a lick set, cleared and set behind a slow gap read',
    async () => {
      const { remote, owner, until, within, post, pump, ask } = s;
      await ask('One.');
      await post({ hold: 'snapshots' });
      const opening = remote.watch({ busy: true });
      await until(async () => (await post({ held: 'snapshot' })) >= 1, 'the held busy snapshot');
      await post({ bulk: 120 });
      await post({ hold: 'entries' });
      await post({ release: 'snapshots' });
      const watched = pump((await opening).events);
      await until(async () => (await post({ held: 'entries' })) >= 1, 'the held gap read');
      await post({ lick: 'set' });
      await within(
        3000,
        until(() => watched.seen.some((e) => e.t === 'busy'), 'the busy line')
      );
      await window.pause(300);
      await post({ lick: 'clear' });
      await window.pause(300);
      await post({ lick: 'set' });
      await window.pause(300);
      await post({ release: 'entries' });
      await window.pause(300);
      const seen = [...watched.seen];
      await watched.stop();
      await watched.done;
      await owner.release();
      return { seen };
    }
  );
  assert.deepEqual(shape(result.seen), ['busy:true:pending-lick']);
});

test('a Session that closes while a watch reads a gap for what it buffered ends the stream at once, without waiting for the read', async (t) => {
  const answer = `Streamed ${'word '.repeat(30)}done.`;
  const page = await open(t, [['tps', '25'], step({ answer: 'One.' }), step({ answer })]);
  const result = await staged(page, 'a Session closing behind a slow gap read', () =>
    window.behindGap({ closeHarness: true })
  );
  endedAtOnce(result);
});

test('a watch whose source ends while it reads a gap for what it buffered ends at once, after the events it sent', async (t) => {
  const answer = `Streamed ${'word '.repeat(30)}done.`;
  const page = await open(t, [['tps', '25'], step({ answer: 'One.' }), step({ answer })]);
  const result = await staged(page, 'a source ending behind a slow gap read', () =>
    window.behindGap({ endWatch: true })
  );
  endedAtOnce(result);
  assert.deepEqual(result.rejections, []);
});

test('a Session that closes while a watch is still opening refuses it with the Session error or ends it at once, and leaves nothing attached', async (t) => {
  const page = await open(t, [step({ answer: 'One.' })]);
  const result = await staged(page, 'a Session closing during the setup', async () => {
    const { remote, owner, until, within, post, pump, paged } = s;
    const since = await paged('One.');
    const before = await post({ attached: true });
    await post({ hold: 'read' });
    const opening = remote.watch({ since, busy: true }).then(
      (opened) => ({ opened }),
      (error) => ({ refused: error.message })
    );
    await until(async () => (await post({ held: 'read' })) >= 1, 'the held recall page');
    const closed = await post({ closeHarness: true });
    await post({ release: 'read' });
    const outcome = await within(3000, opening);
    let seen;
    if (outcome.opened) {
      const watched = pump(outcome.opened.events);
      await within(3000, watched.done);
      seen = watched.seen;
    }
    await window.pause(300);
    const after = await post({ attached: true });
    await owner.release();
    return { closed, refused: outcome.refused, seen, before, after };
  });
  assert.equal(result.closed, true);
  if (result.refused !== undefined) assert.match(result.refused, /Session is closed/);
  else
    assert.deepEqual(result.seen.at(-1), {
      t: 'end',
      reason: 'error',
      message: 'Watch is stopped',
    });
  assert.deepEqual(result.after, result.before);
});

test('a watch cancelled while it reads the busy state releases its watch and its commit observer at once', async (t) => {
  const page = await open(t, []);
  const result = await staged(page, 'a cancelled setup', async () => {
    const { local, owner, ctx, until, within, post } = s;
    const before = await post({ attached: true });
    await post({ hold: 'snapshots' });
    const cancel = withCancel(ctx);
    const request = { agentId: null, since: null, thinking: false, busy: true };
    const outcome = local.remote.watch(request, cancel.context).then(
      () => 'opened',
      (error) => error?.name ?? String(error)
    );
    await until(async () => (await post({ held: 'snapshot' })) >= 1, 'the held busy snapshot');
    const during = await post({ attached: true });
    cancel.cancel();
    const rejected = await within(2000, outcome);
    await window.pause(300);
    const cancelled = await post({ attached: true });
    await post({ release: 'snapshots' });
    await window.pause(500);
    const released = await post({ attached: true });
    const rejections = await post({ rejections: true });
    await owner.release();
    return { before, during, rejected, cancelled, released, rejections };
  });
  assert.deepEqual(result.during, {
    watches: result.before.watches + 1,
    observers: result.before.observers + 1,
  });
  assert.ok(!['opened', 'pending'].includes(result.rejected), result.rejected);
  assert.deepEqual(result.cancelled, result.before, 'the cancelled setup was left attached');
  assert.deepEqual(result.released, result.before);
  assert.deepEqual(result.rejections, []);
});

test('a watch whose conversation changes past the stream limit while it opens gets only the stream-behind end', async (t) => {
  const page = await open(t, [['remote-limit', '20']]);
  const result = await staged(page, 'an overflowing setup', async () => {
    const { local, owner, ctx, until, post } = s;
    await post({ hold: 'snapshots' });
    const request = { agentId: null, since: null, thinking: false, busy: true };
    const opening = local.remote.watch(request, ctx);
    await until(async () => (await post({ held: 'snapshot' })) >= 1, 'the held busy snapshot');
    await post({ fillers: 25 });
    await post({ release: 'snapshots' });
    const opened = await opening;
    const events = [];
    let done = false;
    for (let poll = 0; poll < 10 && !done; poll++) {
      const batch = await local.remote.next(opened.stream, 300, ctx);
      events.push(...batch.events);
      done = batch.done;
    }
    await owner.release();
    return { ok: opened.ok, events, done };
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.events, [
    { t: 'end', reason: 'error', message: 'the stream fell too far behind' },
  ]);
  assert.equal(result.done, true);
});

test('a run that ends before a watch attaches is history, and the stream starts after it', async (t) => {
  const page = await open(t, [step({ answer: 'Hello.' }), step({ answer: 'Sentinel.' })]);
  const result = await staged(page, 'a run before the attachment', async () => {
    const { remote, owner, until, post, pump, ask, ended } = s;
    await post({ hold: 'watch' });
    const opening = remote.watch();
    await until(async () => (await post({ held: 'watch' })) >= 1, 'the held attachment');
    await ask('Hello.');
    await post({ release: 'watch' });
    const opened = await opening;
    const watched = pump(opened.events);
    await ask('Sentinel.');
    await until(() => ended(watched.seen), 'the sentinel run');
    const history = await remote.history({ before: opened.history, limit: 50 });
    await watched.stop();
    await watched.done;
    await owner.release();
    return { head: opened.head, history: history.events, seen: watched.seen };
  });
  const users = (events) => events.filter((e) => e.t === 'user').map((e) => e.text);
  assert.deepEqual(users(result.history), ['Hello.']);
  assert.deepEqual(shape(result.history.slice(-1)), ['text:Hello.']);
  assert.ok(result.head, 'the watch had no head');
  assert.deepEqual(shape(result.seen), [
    'run:start',
    'user:Sentinel.',
    'text:Sentinel.',
    'run:end:stop',
  ]);
});

test('a lick set and cleared while a watch pages back for its history gives no busy line', async (t) => {
  const page = await open(t, [step({ answer: 'One.' }), step({ answer: 'Two.' })]);
  const result = await staged(page, 'a lick during a held recall', async () => {
    const { remote, owner, until, post, pump, ask, ended, idle, paged } = s;
    const since = await paged('One.');
    await post({ hold: 'entries' });
    const opening = remote.watch({ since, busy: true });
    await until(async () => (await post({ held: 'entries' })) >= 1, 'the held recall');
    await post({ lick: 'set' });
    await window.pause(300);
    await post({ lick: 'clear' });
    await post({ release: 'entries' });
    const opened = await opening;
    const watched = pump(opened.events);
    await ask('Two.');
    await until(() => ended(watched.seen) && idle(watched.seen), 'the sentinel run');
    await window.pause(300);
    await watched.stop();
    await watched.done;
    await owner.release();
    return { busy: opened.busy, seen: watched.seen };
  });
  assert.equal(result.busy, false);
  assert.deepEqual(shape(result.seen), [
    'text:One.',
    'busy:true:cone',
    'run:start',
    'user:Two.',
    'text:Two.',
    'run:end:stop',
    'busy:false',
  ]);
});

test('unrelated commits while a watch opens leave it open, and a later run reaches it', async (t) => {
  const page = await open(t, [['remote-limit', '20'], step({ answer: 'Sentinel.' })]);
  const result = await staged(page, 'unrelated traffic during the setup', async () => {
    const { remote, owner, until, post, pump, ask, ended, idle } = s;
    await post({ hold: 'snapshots' });
    const opening = remote.watch({ busy: true });
    await until(async () => (await post({ held: 'snapshot' })) >= 1, 'the held busy snapshot');
    await post({ unrelated: 25 });
    await post({ release: 'snapshots' });
    const opened = await opening;
    const watched = pump(opened.events);
    await ask('Sentinel.');
    await until(() => ended(watched.seen) && idle(watched.seen), 'the sentinel run');
    await watched.stop();
    await watched.done;
    await owner.release();
    return { busy: opened.busy, seen: watched.seen };
  });
  assert.equal(result.busy, false);
  assert.deepEqual(shape(result.seen), [
    'busy:true:cone',
    'run:start',
    'user:Sentinel.',
    'text:Sentinel.',
    'run:end:stop',
    'busy:false',
  ]);
});

test('a watch opened while an answer streams during its history read gets the streamed prefix before the answer ends', async (t) => {
  const answer = `PREFIX-7 ${'word '.repeat(30)}done.`;
  const page = await open(t, [['tps', '25'], step({ answer: 'One.' }), step({ answer })]);
  const result = await staged(page, 'a streamed answer during a held recall', async () => {
    const { remote, owner, until, post, pump, send, ended, idle, paged } = s;
    const since = await paged('One.');
    const reference = pump((await remote.watch({ busy: true })).events);
    await post({ hold: 'entries' });
    const opening = remote.watch({ since, busy: true });
    await until(async () => (await post({ held: 'entries' })) >= 1, 'the held recall');
    await send('Two.');
    const prefixed = (seen) => seen.some((e) => e.t === 'text' && e.delta.includes('PREFIX-7'));
    await until(() => prefixed(reference.seen), 'the streamed prefix');
    await post({ release: 'entries' });
    const opened = pump((await opening).events);
    await until(() => prefixed(opened.seen), 'the prefix in the opened watch');
    const streaming = !ended(reference.seen);
    await until(() => ended(opened.seen) && idle(opened.seen), 'the answer');
    for (const watched of [reference, opened]) {
      await watched.stop();
      await watched.done;
    }
    await owner.release();
    return { streaming, opened: opened.seen };
  });
  assert.equal(result.streaming, true, 'the answer had ended before the prefix arrived');
  const lines = shape(result.opened);
  assert.ok(lines.includes(`text:${answer}`), JSON.stringify(lines));
  assert.equal(lines.at(-2), 'run:end:stop');
});
