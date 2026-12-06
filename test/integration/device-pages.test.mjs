import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';
import { proxyId } from './fixtures/seeds.mjs';

const chrome = await launch();
after(() => chrome.close());
const seeds = [{ name: 'PAGES', value: 'SEEDED-PAGES-1', placeholder: proxyId(800) }];
const later = (name, value, at) => ({ kind: 'secret', name, value, placeholder: proxyId(at) });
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
async function open(t, query, hold = 'SEEDED-') {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  await staged(
    page,
    'the failing worker',
    async (config) => {
      window.f = await window.startFailures(config);
    },
    { seeds, query, hold }
  );
  return page;
}

test('a failed answer paged in outside the live window is masked when its value is sealed, then shown with the new placeholder', async (t) => {
  const fresh = 'KEPT-VALUE-1';
  const turns = 60;
  const steps = [
    step({ error: `Refused ${fresh}` }),
    ...Array.from({ length: turns - 1 }, (_, n) => step({ answer: `Fine ${n}.` })),
  ];
  const page = await open(t, steps, null);
  const result = await staged(
    page,
    'a paged failure sealed later',
    async ({ turns, fresh, sealed }) => {
      const { local, owner, vault, until } = f;
      const ctx = BACKGROUND_CONTEXT;
      for (let n = 0; n < turns; n++)
        await local.control.wait(
          (
            await local.control.send(
              { text: `Turn ${n}.`, whenBusy: 'followUp', requestId: null },
              ctx
            )
          ).submissionId,
          ctx
        );
      const { agent } = createAgentModel(local);
      await agent.ready();
      const cone = agent.active();
      const shown = () => JSON.stringify(agent.messages(cone));
      await until(() => shown().includes(`Fine ${turns - 2}.`), 'the last answer');
      for (let guard = 0; guard < 20 && agent.hasOlder(cone); guard++)
        await agent.older(cone, agent.messages(cone)[0].id);
      const window = local.transcript.value.entries.map((e) => e.id);
      const seen = [];
      const record = () => seen.push(shown());
      agent.on('messages', record);
      agent.on('message', record);
      const before = shown();
      const version = local.vault.value.version;
      vault.add(sealed);
      vault.publish({ needed: true, version: vault.version });
      await until(() => local.vault.value.version > version, 'the newer vault version');
      await Promise.race([
        until(() => shown().includes(sealed.placeholder), 'the new placeholder'),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
      const out = { before, seen, last: shown(), window };
      await owner.release();
      return out;
    },
    { turns, fresh, sealed: later('KEPTVALUE', fresh, 801) }
  );
  assert.ok(result.before.includes(`Refused ${fresh}`), 'the failure was paged in');
  assert.ok(result.window.length < turns * 2, 'the failure was outside the live window');
  assert.ok(result.seen.length > 0);
  for (const text of result.seen) assert.ok(!text.includes(fresh), text.slice(0, 300));
  assert.ok(result.last.includes(`Refused ${proxyId(801)}`), result.last.slice(0, 300));
});

test("an agent's view kept while its new conversation is looked up is masked and scrubbed again when a value in it is sealed", async (t) => {
  const fresh = 'MOVE-VALUE-1';
  const page = await open(t, [step({ error: `Refused ${fresh}` })], null);
  const result = await staged(
    page,
    'a sealed value during a move',
    async ({ fresh, sealed }) => {
      const { local, viewer, owner, vault, until, events, post, failures } = f;
      const ctx = BACKGROUND_CONTEXT;
      await local.prompt('Try.').catch(() => undefined);
      const errors = (c) =>
        (c.views.value?.cone?.entries ?? [])
          .filter((e) => e.kind === 'pi.assistant')
          .map((e) => e.model[0].errorMessage);
      await until(
        () => [local, viewer].every((c) => errors(c)[0]?.includes(fresh)) && failures(local).length,
        'the shown failure'
      );
      const from = await post({ holdMoves: true });
      const answer = local.transcript.value.entries.findLast((e) => e.kind === 'pi.assistant');
      const rewinding = local.control.rewindAgent('cone', `e${answer.id}`, ctx);
      await until(async () => (await post({ heldMoves: true })) > 0, 'the held lookup');
      const version = local.vault.value.version;
      const cut = events.length;
      vault.add(sealed);
      vault.publish({ needed: true, version: vault.version });
      await until(() => local.vault.value.version > version, 'the newer vault version');
      await Promise.race([
        until(
          () => [local, viewer].every((c) => errors(c)[0]?.includes(sealed.placeholder)),
          'the new placeholder'
        ),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
      const out = {
        from,
        moved: Number(local.views.value.cone.conversation.id),
        shown: [local, viewer].map((c) => errors(c)[0]),
        after: events.slice(cut),
      };
      await post({ releaseMoves: true });
      const rewound = await rewinding;
      await until(
        () => Number(local.views.value.cone?.conversation.id) !== out.from,
        'the moved view'
      );
      await owner.release();
      return { ...out, rewound: rewound.done };
    },
    { fresh, sealed: later('MOVEVALUE', fresh, 802) }
  );
  assert.equal(result.moved, result.from, 'the old view was still shown');
  assert.equal(result.rewound, true);
  assert.ok(result.after.length > 0);
  for (const text of result.after) assert.ok(!text.includes(fresh), text.slice(0, 300));
  assert.deepEqual(result.shown, Array(2).fill(`Refused ${proxyId(802)}`));
});

test('an answer the chat first held while its error text waited shows the scrubbed text after it leaves the live window', async (t) => {
  const turns = 60;
  const steps = [
    step({ error: 'Refused SEEDED-PAGES-1' }),
    ...Array.from({ length: turns }, (_, n) => step({ answer: `Fine ${n}.` })),
  ];
  const page = await open(t, steps, 'SEEDED-PAGES');
  const result = await staged(
    page,
    'a held answer that scrolls out',
    async (turns) => {
      const { local, owner, vault, until, failures } = f;
      const ctx = BACKGROUND_CONTEXT;
      const ask = async (text) =>
        local.control.wait(
          (await local.control.send({ text, whenBusy: 'followUp', requestId: null }, ctx))
            .submissionId,
          ctx
        );
      const { agent } = createAgentModel(local);
      await agent.ready();
      const cone = agent.active();
      const shown = () => JSON.stringify(agent.messages(cone));
      await ask('Fail.');
      await until(() => failures(local).length === 1 && vault.heldReplies, 'the held failure');
      await until(() => agent.messages(cone).length >= 2, 'the held answer in the chat');
      vault.releaseReplies();
      await until(() => failures(local)[0]?.includes('fnox_'), 'the scrubbed failure');
      await until(() => shown().includes('Refused fnox_'), 'the scrubbed answer in the chat');
      for (let n = 0; n < turns; n++) await ask(`Turn ${n}.`);
      await until(() => shown().includes(`Fine ${turns - 1}.`), 'the last answer');
      const out = {
        inWindow: local.transcript.value.entries.some(
          (e) => e.kind === 'pi.assistant' && e.model[0].stopReason === 'error'
        ),
        last: shown(),
      };
      await owner.release();
      return out;
    },
    turns
  );
  assert.equal(result.inWindow, false, 'the failure was still in the live window');
  assert.ok(result.last.includes(`Refused ${proxyId(800)}`), result.last.slice(0, 300));
});

test('a seal masks the live and paged failures of every cone in the same notification, and none shows the value again', async (t) => {
  const fresh = 'BOTH-VALUE-1';
  const turns = 60;
  const cone = (name) => [
    step({ error: `Refused ${fresh} ${name} first` }),
    ...Array.from({ length: turns - 2 }, (_, n) => step({ answer: `Fine ${name} ${n}.` })),
    step({ error: `Refused ${fresh} ${name} last` }),
  ];
  const page = await open(t, [...cone('a'), ...cone('b')], null);
  const result = await staged(
    page,
    'two cones sealed at once',
    async ({ turns, fresh, sealed }) => {
      const { local, owner, vault, until } = f;
      const ctx = BACKGROUND_CONTEXT;
      const other = (await local.control.createCone('b', ctx)).id;
      const ask = async (agentId, text) =>
        local.control.wait(
          (
            await local.control.send(
              { text, whenBusy: 'followUp', requestId: null, ...(agentId ? { agentId } : {}) },
              ctx
            )
          ).submissionId,
          ctx
        );
      for (let n = 0; n < turns; n++) await ask(null, `A ${n}.`);
      for (let n = 0; n < turns; n++) await ask(other, `B ${n}.`);
      const { agent } = createAgentModel(local);
      await agent.ready();
      const cones = ['cone', other];
      const failures = (id) =>
        agent
          .messages(id)
          .filter((m) => m.role === 'assistant' && m.status === 'error')
          .map((m) => JSON.stringify(m));
      for (const id of cones) {
        await until(() => agent.messages(id).length > 0, 'the cone');
        for (let guard = 0; guard < 20 && agent.hasOlder(id); guard++)
          await agent.older(id, agent.messages(id)[0].id);
        await until(
          () => failures(id).length === 2 && failures(id).every((m) => m.includes(fresh)),
          'both failures shown'
        );
      }
      const windows = cones.map((id) => local.views.value[id].entries.length);
      const snapshots = [];
      const read = (why) => snapshots.push({ why, shown: cones.flatMap((id) => failures(id)) });
      for (const event of ['messages', 'message', 'agents', 'hold'])
        agent.on(event, () => read(event));
      vault.add(sealed);
      vault.publish({ needed: true, version: vault.version });
      await until(
        () => cones.every((id) => failures(id).every((m) => m.includes(sealed.placeholder))),
        'every failure scrubbed again'
      );
      read('end');
      await owner.release();
      return { windows, snapshots };
    },
    { turns, fresh, sealed: later('BOTHVALUE', fresh, 803) }
  );
  assert.ok(result.windows.every((size) => size < turns * 2));
  assert.ok(result.snapshots.length > 1);
  let after = false;
  for (const { why, shown } of result.snapshots) {
    assert.equal(shown.length, 4, why);
    const raw = shown.filter((m) => m.includes(fresh)).length;
    if (raw < 4) after = true;
    assert.ok(!after || raw === 0, `${why}: ${raw} of 4 failures still show the value`);
  }
  const last = result.snapshots.at(-1).shown;
  assert.ok(last.every((m) => m.includes(proxyId(803))));
});

test('vault churn while a reload is in flight leaves one reload running and one trailing pass for the newest state', async (t) => {
  const fresh = 'CHURN-VALUE-1';
  const turns = 60;
  const steps = [
    step({ error: `Refused ${fresh}` }),
    ...Array.from({ length: turns - 1 }, (_, n) => step({ answer: `Fine ${n}.` })),
  ];
  const page = await open(t, steps, null);
  const result = await staged(
    page,
    'a reload under vault churn',
    async ({ turns, fresh, extra }) => {
      const { local, owner, vault, until } = f;
      const ctx = BACKGROUND_CONTEXT;
      for (let n = 0; n < turns; n++)
        await local.control.wait(
          (
            await local.control.send(
              { text: `Turn ${n}.`, whenBusy: 'followUp', requestId: null },
              ctx
            )
          ).submissionId,
          ctx
        );
      const gate = { on: false, held: [], reads: [] };
      const control = {
        ...local.control,
        async entries(request, using) {
          if (gate.on) {
            gate.reads.push([request.minEntryId ?? null, request.maxEntryId ?? null]);
            if (gate.reads.length === 1) await new Promise((resolve) => gate.held.push(resolve));
          }
          return local.control.entries(request, using);
        },
      };
      const { agent } = createAgentModel({ ...local, control });
      await agent.ready();
      const cone = agent.active();
      const shown = () => JSON.stringify(agent.messages(cone));
      await until(() => shown().includes(`Fine ${turns - 2}.`), 'the last answer');
      for (let guard = 0; guard < 20 && agent.hasOlder(cone); guard++)
        await agent.older(cone, agent.messages(cone)[0].id);
      await until(() => shown().includes(`Refused ${fresh}`), 'the paged failure');
      gate.on = true;
      const version = local.vault.value.version;
      for (const [at, record] of extra.entries()) {
        vault.add(record);
        vault.publish({ needed: true, version: vault.version });
        if (at === 0) await until(() => gate.held.length === 1, 'the held reload');
      }
      await until(
        () => local.vault.value.version >= version + extra.length,
        'the last vault version'
      );
      await new Promise((resolve) => setTimeout(resolve, 500));
      const heldReads = gate.reads.length;
      for (const resolve of gate.held.splice(0)) resolve();
      await until(() => shown().includes(extra[0].placeholder), 'the reloaded failure');
      await new Promise((resolve) => setTimeout(resolve, 500));
      await owner.release();
      return { heldReads, reads: gate.reads, last: shown() };
    },
    {
      turns,
      fresh,
      extra: Array.from({ length: 6 }, (_, n) =>
        later(`CHURN${n}`, n ? `UNUSED-CHURN-${n}` : fresh, 804 + n)
      ),
    }
  );
  assert.equal(result.heldReads, 1, JSON.stringify(result.reads));
  const passes = result.reads.filter(([, max]) => max === result.reads[0][1]);
  assert.equal(passes.length, 2, JSON.stringify(result.reads));
  assert.deepEqual(result.reads[1], result.reads[0]);
  assert.ok(!result.last.includes(fresh));
});

test('a reload after a seal reads only the entries the chat keeps, never across an open gap', async (t) => {
  const fresh = 'GAP-VALUE-1';
  const turns = 60;
  const steps = [
    step({ error: `Refused ${fresh}` }),
    ...Array.from({ length: turns + 2 }, (_, n) => step({ answer: `Fine ${n}.` })),
  ];
  const page = await open(t, steps, null);
  const result = await staged(
    page,
    'a reload around an open gap',
    async ({ turns, fresh, sealed }) => {
      const { local, owner, vault, until } = f;
      const ctx = BACKGROUND_CONTEXT;
      const ask = async (text) =>
        local.control.wait(
          (await local.control.send({ text, whenBusy: 'followUp', requestId: null }, ctx))
            .submissionId,
          ctx
        );
      const real = local.views;
      const heard = new Set();
      let frozen = null;
      real.subscribe(() => {
        if (!frozen) for (const listener of heard) listener(real.value);
      });
      const views = {
        get value() {
          return frozen ?? real.value;
        },
        subscribe(listener) {
          heard.add(listener);
          return () => heard.delete(listener);
        },
      };
      const reads = { refuse: true, seen: [] };
      const control = {
        ...local.control,
        async entries(request, using) {
          if (request.minEntryId !== undefined && reads.refuse) throw new Error('no gap fills');
          if (!reads.refuse) reads.seen.push([request.minEntryId ?? null, request.maxEntryId]);
          return local.control.entries(request, using);
        },
      };
      const { agent } = createAgentModel({ ...local, views, control });
      await agent.ready();
      const cone = agent.active();
      const shown = () => JSON.stringify(agent.messages(cone));
      for (let n = 0; n < 3; n++) await ask(`Early ${n}.`);
      await until(() => shown().includes('Fine 1.') && shown().includes(fresh), 'the early turns');
      const early = Math.max(...real.value[cone].entries.map((e) => Number(e.id)));
      frozen = real.value;
      for (let n = 0; n < turns; n++) await ask(`Late ${n}.`);
      const jumped = real.value[cone];
      frozen = null;
      for (const listener of heard) listener(real.value);
      await until(() => shown().includes(`Fine ${turns + 1}.`), 'the jumped view');
      await new Promise((resolve) => setTimeout(resolve, 300));
      const gap = { after: early, upTo: Number(jumped.entries[0].id) };
      reads.refuse = false;
      vault.add(sealed);
      vault.publish({ needed: true, version: vault.version });
      await until(() => shown().includes(sealed.placeholder), 'the reloaded failure');
      await new Promise((resolve) => setTimeout(resolve, 300));
      const out = { gap, before: jumped.before, reads: reads.seen, last: shown() };
      await owner.release();
      return out;
    },
    { turns, fresh, sealed: later('GAPVALUE', fresh, 811) }
  );
  assert.ok(result.gap.upTo > result.gap.after + 1, JSON.stringify(result.gap));
  assert.ok(result.reads.length > 0);
  for (const [min, max] of result.reads)
    assert.ok(
      max <= result.gap.after || (min ?? 0) >= result.gap.upTo,
      `${min}..${max} reads into the gap ${JSON.stringify(result.gap)}`
    );
  assert.ok(!result.last.includes(fresh));
});

test('a cone that is still listed but has no view is masked with the others when a value is sealed', async (t) => {
  const fresh = 'HIDDEN-VALUE-1';
  const page = await open(
    t,
    [step({ error: `Refused ${fresh} a` }), step({ error: `Refused ${fresh} b` })],
    null
  );
  const result = await staged(
    page,
    'a hidden cone sealed',
    async ({ fresh, sealed }) => {
      const { local, owner, vault, until } = f;
      const ctx = BACKGROUND_CONTEXT;
      const other = (await local.control.createCone('b', ctx)).id;
      const ask = async (agentId, text) =>
        local.control.wait(
          (
            await local.control.send(
              { text, whenBusy: 'followUp', requestId: null, ...(agentId ? { agentId } : {}) },
              ctx
            )
          ).submissionId,
          ctx
        );
      await ask(null, 'A.');
      await ask(other, 'B.');
      const real = local.views;
      const heard = new Set();
      let hidden = false;
      const shown = () => {
        if (!hidden) return real.value;
        const { [other]: _, ...rest } = real.value;
        return rest;
      };
      real.subscribe(() => {
        for (const listener of heard) listener(shown());
      });
      const views = {
        get value() {
          return shown();
        },
        subscribe(listener) {
          heard.add(listener);
          return () => heard.delete(listener);
        },
      };
      const { agent } = createAgentModel({ ...local, views });
      await agent.ready();
      const cones = ['cone', other];
      const failures = (id) =>
        agent
          .messages(id)
          .filter((m) => m.role === 'assistant' && m.status === 'error')
          .map((m) => JSON.stringify(m));
      await until(
        () => cones.every((id) => failures(id).length === 1 && failures(id)[0].includes(fresh)),
        'both failures shown'
      );
      hidden = true;
      for (const listener of heard) listener(shown());
      const listed = agent.list().some((row) => row.id === other);
      const kept = failures(other);
      const snapshots = [];
      const read = (why) => snapshots.push({ why, shown: cones.flatMap((id) => failures(id)) });
      for (const event of ['messages', 'message', 'agents', 'hold'])
        agent.on(event, () => read(event));
      vault.add(sealed);
      vault.publish({ needed: true, version: vault.version });
      await until(
        () => cones.every((id) => failures(id).every((m) => m.includes(sealed.placeholder))),
        'both failures scrubbed again'
      );
      read('end');
      await owner.release();
      return { listed, kept, snapshots };
    },
    { fresh, sealed: later('HIDDENVALUE', fresh, 812) }
  );
  assert.equal(result.listed, true);
  assert.ok(result.kept[0].includes(fresh), 'the hidden cone kept its messages');
  let after = false;
  for (const { why, shown } of result.snapshots) {
    assert.equal(shown.length, 2, why);
    const raw = shown.filter((m) => m.includes(fresh)).length;
    if (raw < 2) after = true;
    assert.ok(!after || raw === 0, `${why}: ${raw} of 2 failures still show the value`);
  }
});

test('views and pages from an older worker without an epoch show their failure texts masked, and the rest of their history', async (t) => {
  const fresh = 'OLDER-VALUE-1';
  const turns = 60;
  const steps = [
    step({ error: `Refused ${fresh}` }),
    ...Array.from({ length: turns - 1 }, (_, n) => step({ answer: `Fine ${n}.` })),
  ];
  const page = await open(t, steps, null);
  const result = await staged(
    page,
    'an unstamped worker',
    async ({ turns, fresh, sealed }) => {
      const { local, owner, vault, until } = f;
      const ctx = BACKGROUND_CONTEXT;
      for (let n = 0; n < turns; n++)
        await local.control.wait(
          (
            await local.control.send(
              { text: `Turn ${n}.`, whenBusy: 'followUp', requestId: null },
              ctx
            )
          ).submissionId,
          ctx
        );
      const bare = (view) => {
        if (!view) return view;
        const { 'slicc.shown': _, ...docs } = view.docs;
        return { ...view, docs };
      };
      const strip = (state, map) => ({
        get value() {
          return map(state.value);
        },
        subscribe: (listener) => state.subscribe(() => listener(map(state.value))),
      });
      const views = strip(local.views, (all) =>
        Object.fromEntries(Object.entries(all ?? {}).map(([id, view]) => [id, bare(view)]))
      );
      const transcript = strip(local.transcript, bare);
      const control = {
        ...local.control,
        async entries(request, using) {
          const { epoch: _, ...page } = await local.control.entries(request, using);
          return page;
        },
      };
      const { agent } = createAgentModel({ ...local, views, transcript, control });
      await agent.ready();
      const cone = agent.active();
      const texts = () => JSON.stringify(agent.messages(cone));
      await until(() => texts().includes(`Fine ${turns - 2}.`), 'the last answer');
      for (let guard = 0; guard < 20 && agent.hasOlder(cone); guard++)
        await agent.older(cone, agent.messages(cone)[0].id);
      const first = agent.messages(cone)[0];
      const before = {
        hasOlder: agent.hasOlder(cone),
        first: first.text,
        fine: texts().includes('Fine 0.'),
        failure: agent
          .messages(cone)
          .filter((m) => m.role === 'assistant' && m.status === 'error')
          .map((m) => JSON.stringify(m)),
      };
      const seen = [];
      for (const event of ['messages', 'message']) agent.on(event, () => seen.push(texts()));
      vault.add(sealed);
      vault.publish({ needed: true, version: vault.version });
      const version = local.vault.value.version;
      await until(() => local.vault.value.version >= version, 'the newer vault version');
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const out = { before, seen, last: texts() };
      await owner.release();
      return out;
    },
    { turns, fresh, sealed: later('OLDERVALUE', fresh, 813) }
  );
  assert.deepEqual(result.before.hasOlder, false);
  assert.equal(result.before.first, 'Turn 0.');
  assert.equal(result.before.fine, true);
  assert.equal(result.before.failure.length, 1);
  assert.ok(!result.before.failure[0].includes(fresh), result.before.failure[0]);
  for (const text of [...result.seen, result.last]) assert.ok(!text.includes(fresh));
  assert.ok(result.last.includes('Fine 0.'));
});

test('a reload that fails still runs the pass queued behind it for the newest vault state', async (t) => {
  const fresh = 'RETRY-VALUE-1';
  const turns = 60;
  const steps = [
    step({ error: `Refused ${fresh}` }),
    ...Array.from({ length: turns - 1 }, (_, n) => step({ answer: `Fine ${n}.` })),
  ];
  const page = await open(t, steps, null);
  const result = await staged(
    page,
    'a failed reload with a pass behind it',
    async ({ turns, fresh, extra }) => {
      const { local, owner, vault, until } = f;
      const ctx = BACKGROUND_CONTEXT;
      for (let n = 0; n < turns; n++)
        await local.control.wait(
          (
            await local.control.send(
              { text: `Turn ${n}.`, whenBusy: 'followUp', requestId: null },
              ctx
            )
          ).submissionId,
          ctx
        );
      const gate = { on: false, held: [], reads: 0 };
      const control = {
        ...local.control,
        async entries(request, using) {
          if (gate.on && request.minEntryId !== undefined) {
            gate.reads += 1;
            if (gate.reads === 1) {
              await new Promise((resolve) => gate.held.push(resolve));
              throw new Error('the link dropped');
            }
          }
          return local.control.entries(request, using);
        },
      };
      const { agent } = createAgentModel({ ...local, control });
      await agent.ready();
      const cone = agent.active();
      const shown = () => JSON.stringify(agent.messages(cone));
      await until(() => shown().includes(`Fine ${turns - 2}.`), 'the last answer');
      for (let guard = 0; guard < 20 && agent.hasOlder(cone); guard++)
        await agent.older(cone, agent.messages(cone)[0].id);
      await until(() => shown().includes(`Refused ${fresh}`), 'the paged failure');
      gate.on = true;
      const version = local.vault.value.version;
      vault.add(extra[0]);
      vault.publish({ needed: true, version: vault.version });
      await until(() => gate.held.length === 1, 'the held reload');
      vault.add(extra[1]);
      vault.publish({ needed: true, version: vault.version });
      await until(() => local.vault.value.version >= version + 2, 'the last vault version');
      await new Promise((resolve) => setTimeout(resolve, 500));
      for (const resolve of gate.held.splice(0)) resolve();
      await Promise.race([
        until(() => shown().includes(extra[0].placeholder), 'the reloaded failure'),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
      const out = { reads: gate.reads, last: shown() };
      await owner.release();
      return out;
    },
    {
      turns,
      fresh,
      extra: [later('RETRY0', fresh, 814), later('RETRY1', 'UNUSED-RETRY-1', 815)],
    }
  );
  assert.ok(result.reads >= 2, `${result.reads} reloads read`);
  assert.ok(result.last.includes(`Refused ${proxyId(814)}`), result.last.slice(0, 300));
});

test('a reload stops reading a range that the gap cap drops while it runs', async (t) => {
  const page = await open(t, [step({ answer: 'Fine.' })], null);
  const result = await staged(
    page,
    'a range dropped mid-reload',
    async (sealed) => {
      const { local, owner, vault, until, post } = f;
      await post({ bulk: 300 });
      const real = local.views;
      const heard = new Set();
      let frozen = null;
      real.subscribe(() => {
        if (!frozen) for (const listener of heard) listener(real.value);
      });
      const views = {
        get value() {
          return frozen ?? real.value;
        },
        subscribe(listener) {
          heard.add(listener);
          return () => heard.delete(listener);
        },
      };
      const gate = { fills: null, after: null, passFills: false, held: [], reads: [] };
      const control = {
        ...local.control,
        async entries(request, using) {
          const fill = gate.after !== null && request.minEntryId === gate.after + 1;
          if (fill && !gate.passFills)
            await new Promise((resolve) => gate.held.push({ fill: true, resolve }));
          if (!fill && request.minEntryId !== undefined && gate.after !== null) {
            gate.reads.push([request.minEntryId, request.maxEntryId, Date.now()]);
            if (gate.reads.length === 1)
              await new Promise((resolve) => gate.held.push({ fill: false, resolve }));
          }
          return local.control.entries(request, using);
        },
      };
      const { agent } = createAgentModel({ ...local, views, control });
      await agent.ready();
      const cone = agent.active();
      await until(() => agent.hasOlder(cone), 'the window');
      for (let guard = 0; guard < 20 && agent.hasOlder(cone); guard++)
        await agent.older(cone, agent.messages(cone)[0]?.id);
      const early = Math.max(...real.value[cone].entries.map((e) => Number(e.id)));
      frozen = real.value;
      await post({ bulk: 4500 });
      await local.control.wait(
        (
          await local.control.send(
            { text: 'Go.', whenBusy: 'followUp', requestId: null },
            BACKGROUND_CONTEXT
          )
        ).submissionId,
        BACKGROUND_CONTEXT
      );
      gate.after = early;
      frozen = null;
      for (const listener of heard) listener(real.value);
      await until(() => gate.held.some((h) => h.fill), 'the held gap fill');
      vault.add(sealed);
      vault.publish({ needed: true, version: vault.version });
      await until(() => gate.held.some((h) => !h.fill), 'the held reload');
      gate.passFills = true;
      for (const held of gate.held.filter((h) => h.fill)) held.resolve();
      await until(() => agent.hasOlder(cone), 'the dropped early range');
      const dropped = Date.now();
      for (const held of gate.held.filter((h) => !h.fill)) held.resolve();
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const out = { early, reads: gate.reads, dropped };
      await owner.release();
      return out;
    },
    later('CAPVALUE', 'UNUSED-CAP-1', 816)
  );
  const [first, ...rest] = result.reads;
  assert.ok(first[1] <= result.early, JSON.stringify(result.reads.slice(0, 3)));
  const late = rest.filter(([, max]) => max <= result.early);
  assert.deepEqual(late, [], 'the reload went on reading the dropped range');
});

test('a page for a conversation that moved still brings its newer epoch, so another cone reloads its kept failure', async (t) => {
  const fresh = 'MOVED-VALUE-1';
  const turns = 60;
  const steps = [
    ...Array.from({ length: turns }, (_, n) => step({ answer: `Fine a ${n}.` })),
    step({ error: `Refused ${fresh} b` }),
    ...Array.from({ length: turns - 1 }, (_, n) => step({ answer: `Fine b ${n}.` })),
  ];
  const page = await open(t, steps, null);
  const result = await staged(
    page,
    'a moved page carries the seal',
    async ({ turns, fresh, sealed }) => {
      const { local, owner, vault, until } = f;
      const ctx = BACKGROUND_CONTEXT;
      const other = (await local.control.createCone('b', ctx)).id;
      const ask = async (agentId, text) =>
        local.control.wait(
          (
            await local.control.send(
              { text, whenBusy: 'followUp', requestId: null, ...(agentId ? { agentId } : {}) },
              ctx
            )
          ).submissionId,
          ctx
        );
      for (let n = 0; n < turns; n++) await ask(null, `A ${n}.`);
      for (let n = 0; n < turns; n++) await ask(other, `B ${n}.`);
      const frozen = (state) => {
        let held = null;
        return {
          freeze: () => {
            held = state.value;
          },
          state: {
            get value() {
              return held ?? state.value;
            },
            subscribe: (listener) =>
              state.subscribe(() => {
                if (!held) listener(state.value);
              }),
          },
        };
      };
      const views = frozen(local.views);
      const transcript = frozen(local.transcript);
      const moved = { on: false };
      const control = {
        ...local.control,
        async entries(request, using) {
          const page = await local.control.entries(request, using);
          return moved.on && request.agentId === 'cone'
            ? { ...page, conversation: page.conversation + 1000 }
            : page;
        },
      };
      const { agent } = createAgentModel({
        ...local,
        views: views.state,
        transcript: transcript.state,
        control,
      });
      await agent.ready();
      const failures = (id) =>
        agent
          .messages(id)
          .filter((m) => m.role === 'assistant' && m.status === 'error')
          .map((m) => JSON.stringify(m));
      await until(() => agent.messages(other).length > 0, 'cone b');
      for (let guard = 0; guard < 20 && agent.hasOlder(other); guard++)
        await agent.older(other, agent.messages(other)[0].id);
      await until(() => failures(other)[0]?.includes(fresh), 'the paged failure in cone b');
      const olderA = agent.hasOlder('cone');
      views.freeze();
      transcript.freeze();
      const version = local.vault.value.version;
      vault.add(sealed);
      vault.publish({ needed: true, version: vault.version });
      await until(() => local.vault.value.version > version, 'the newer vault version');
      await new Promise((resolve) => setTimeout(resolve, 300));
      const beforePage = failures(other);
      moved.on = true;
      await agent.older('cone', agent.messages('cone')[0].id);
      await Promise.race([
        until(() => failures(other)[0]?.includes(sealed.placeholder), 'the reloaded cone b'),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
      const out = { olderA, beforePage, after: failures(other) };
      await owner.release();
      return out;
    },
    { turns, fresh, sealed: later('MOVEDVALUE', fresh, 817) }
  );
  assert.equal(result.olderA, true);
  assert.ok(result.beforePage[0].includes(fresh), 'cone b had not seen the seal yet');
  assert.ok(result.after[0]?.includes(proxyId(817)), JSON.stringify(result.after));
});

test('a listed agent without a view keeps its trust boundary while its earlier history is missing, so a tool title stays the deterministic one', async (t) => {
  const calls = 60;
  const intent = 'Say the supplied intent';
  const steps = [
    ...Array.from({ length: calls }, () =>
      step({ tool: 'bash', args: { command: 'echo hi', intent } })
    ),
    step({ answer: 'Done.' }),
  ];
  const page = await open(t, steps, null);
  const result = await staged(
    page,
    'a hidden agent with an incomplete prefix',
    async (intent) => {
      const { local, owner, until } = f;
      const ctx = BACKGROUND_CONTEXT;
      const other = (await local.control.createCone('b', ctx)).id;
      await local.control.wait(
        (
          await local.control.send(
            { text: 'Go.', whenBusy: 'followUp', requestId: null, agentId: other },
            ctx
          )
        ).submissionId,
        ctx
      );
      const real = local.views;
      const heard = new Set();
      let hidden = false;
      const shown = () => {
        if (!hidden) return real.value;
        const { [other]: _, ...rest } = real.value;
        return rest;
      };
      real.subscribe(() => {
        for (const listener of heard) listener(shown());
      });
      const views = {
        get value() {
          return shown();
        },
        subscribe(listener) {
          heard.add(listener);
          return () => heard.delete(listener);
        },
      };
      const base = local.settings.state;
      const settings = {
        ...local.settings,
        state: {
          get value() {
            return { ...base.value, toolIntents: true };
          },
          subscribe: (listener) =>
            base.subscribe(() => listener({ ...base.value, toolIntents: true })),
        },
      };
      const { agent } = createAgentModel({ ...local, views, settings });
      await agent.ready();
      const titles = () =>
        agent
          .messages(other)
          .flatMap((m) => m.parts ?? [])
          .filter((p) => p.type === 'tool')
          .map((p) => p.tool.title);
      await until(
        () =>
          titles().length > 0 &&
          agent.messages(other).some((m) => JSON.stringify(m).includes('Done.')),
        'the calls'
      );
      const before = { titles: titles(), earlier: agent.hasOlder(other) };
      hidden = true;
      for (const listener of heard) listener(shown());
      const after = titles();
      await owner.release();
      return { before, after, intent };
    },
    intent
  );
  assert.equal(result.before.earlier, true);
  assert.notEqual(result.before.titles[0], result.intent);
  assert.equal(result.after[0], result.before.titles[0]);
  assert.deepEqual(result.after, result.before.titles);
});
