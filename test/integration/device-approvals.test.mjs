import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';
import { proxyId } from './fixtures/seeds.mjs';

const chrome = await launch();
after(() => chrome.close());
const seed = { name: 'B2', value: `SEEDED-'VALUE-1`, placeholder: proxyId(720) };
const ROOT = '/.slicc/test-b2';
const ctx = () => {
  window.startB2 = async ({ seed, hold, refuse, legacy, mode, query }) => {
    await import('/dist-test/page.js');
    const { bootKernel } = await import('/kernel.js');
    const { fakeVault } = await import('/dist-test/scrub-receipts.js');
    const kernel = await bootKernel();
    const until = (check, what) => when([changed, every(50)], check, what);
    if (legacy) {
      const seeder = new Worker('/dist-test/legacy-worker.js?' + new URLSearchParams(legacy), {
        type: 'module',
      });
      await new Promise((ok, no) => {
        seeder.onmessage = ({ data }) => (data.error ? no(new Error(data.error)) : ok());
        seeder.onerror = no;
      });
      seeder.terminate();
    }
    const vault = fakeVault([seed]);
    if (hold) vault.holdReplies(hold);
    if (refuse) vault.fail('redact', 'EACCES', 'vault locked during migration', refuse);
    const params = new URLSearchParams(query);
    params.set('novault', '');
    if (mode) {
      params.set('words', seed.value);
      if (mode === 'frozen') params.set('frozen', '');
    }
    let worker;
    const owner = await startTracked({
      worker: () => {
        worker = new Worker(`/dist-test/${mode ? 'handoff-worker' : 'main-worker'}.js?${params}`, {
          type: 'module',
        });
        worker.postMessage({ vault: vault.port, scrub: vault.pair }, [vault.port]);
        vault.welcome({ scrub: vault.pair, locked: false });
        return worker;
      },
      ...(mode ? {} : { kernel: { connect: () => kernel.connect() } }),
    });
    const past = new Map();
    const watch = (connection) => {
      for (const state of [
        connection.approvals,
        connection.guests,
        connection.transcript,
        connection.monitor,
      ]) {
        const snapshots = [state.value];
        past.set(state, snapshots);
        state.subscribe((value) => snapshots.push(value));
      }
      return connection;
    };
    const local = watch(await owner.connect());
    const viewer = watch(await owner.connect({ readOnly: true }));
    const history = (states, project = (x) => x) => {
      const events = [];
      for (const state of states) {
        const add = (value) => events.push(JSON.stringify(project(value) ?? null));
        past.get(state).forEach(add);
        state.subscribe(add);
      }
      return events;
    };
    const call = (name, extra = {}) =>
      new Promise((resolve) => {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = ({ data }) => {
          port1.close();
          resolve(data);
        };
        worker.postMessage({ ...extra, [name]: port2 }, [port2]);
      });
    return { local, viewer, owner, vault, kernel, until, call, history };
  };
};
async function open(t, config = {}) {
  const page = await chrome.page(t);
  await page.init(ctx);
  await page.goto('/');
  await staged(
    page,
    'the B2 worker',
    async (config) => {
      window.b = await window.startB2(config);
    },
    { seed, query: [], ...config }
  );
  return page;
}
function clean(events) {
  assert.ok(events.length > 0);
  assert.ok(
    events.every((text) => !text.includes('VALUE-1') && !text.includes('SEEDED-')),
    'a device saw an unprepared value'
  );
}
const item = (id, kind, detail, extra = {}) => ({
  id,
  kind,
  agentId: 'cone',
  requester: { kind: 'agent', name: 'cone' },
  tier: 'user',
  state: 'pending',
  decidedBy: null,
  createdAt: 1,
  expiresAt: Date.now() + 180000,
  always: false,
  detail,
  ...extra,
});

test('restart publishes no approval detail or replay until scrubbed, and a pending scoop route waits for migration', async (t) => {
  const sudo = item(
    'apr-old',
    'sudo',
    {
      command: `echo '${seed.value.replaceAll("'", "'\\''")}'`,
      cwd: '/home',
      rootOnly: { [seed.value]: true, [seed.placeholder]: false },
    },
    {
      replay: {
        id: 'kernel-old',
        user: 'cone',
        argv: ['echo', seed.value],
        path: '/bin/echo',
        cwd: '/home',
        rootOnly: { [seed.value]: true, [seed.placeholder]: false },
      },
    }
  );
  const scoop = item(
    'apr-route',
    'guest-message',
    { text: 'Review ' + seed.value, attachments: [] },
    { tier: 'scoop:missing' }
  );
  const page = await open(t, {
    hold: seed.value,
    query: [['persist', ROOT]],
    legacy: [
      ['directory', ROOT],
      ['approval', JSON.stringify(sudo)],
      ['approval', JSON.stringify(scoop)],
    ],
  });
  const result = await staged(page, 'held legacy approvals', async () => {
    const { local, viewer, until, history, call, vault, owner } = b;
    const events = history([local.approvals, viewer.approvals]);
    await until(
      () => vault.heldReplies || local.approvals.value.length,
      'the held approval details'
    );
    const first = [local, viewer].map((c) => c.approvals.value);
    const held = await call('items');
    vault.releaseReplies();
    await until(
      () =>
        [local, viewer].every((c) =>
          c.approvals.value.some((i) => i.id === 'apr-route' && i.state === 'rejected')
        ),
      'the route after migration'
    );
    const stored = await call('items');
    const rows = local.approvals.value;
    await owner.release();
    return { first, held, rows, events, stored };
  });
  assert.deepEqual(result.first, [[], []]);
  clean(result.events);
  assert.equal(result.held.find((i) => i.id === 'apr-route').state, 'pending');
  const shown = result.rows.find((i) => i.id === 'apr-old');
  assert.equal(shown.state, 'withdrawn');
  assert.equal(shown.replay, undefined);
  assert.equal(shown.detail.command, '/bin/echo ' + seed.placeholder);
  assert.deepEqual(shown.detail.rootOnly, { [seed.placeholder]: false });
  const stored = result.stored.find((i) => i.id === 'apr-old');
  assert.deepEqual(stored.replay, sudo.replay);
  assert.deepEqual(stored.detail, shown.detail);
});

test('a refused restart migration retries before releasing legacy and subsequent scoop reviews', async (t) => {
  const legacy = item(
    'apr-refused',
    'guest-message',
    { text: 'Legacy retry ' + seed.value, attachments: [] },
    { tier: 'scoop:missing' }
  );
  const page = await open(t, {
    hold: 'Legacy retry',
    refuse: 'Legacy retry',
    query: [['persist', ROOT]],
    legacy: [
      ['directory', ROOT],
      ['approval', JSON.stringify(legacy)],
    ],
  });
  const result = await staged(
    page,
    'the retried migration',
    async (draft) => {
      const { local, viewer, vault, owner, history, until, call } = b;
      const events = history([local.approvals, viewer.approvals]);
      await until(
        () => vault.errors.some((e) => e.code === 'EACCES') && vault.heldReplies,
        'the refusal and held retry'
      );
      const held = (await call('items')).find((i) => i.id === draft.id).state;
      vault.releaseReplies();
      await call('reply', {
        approve: { ...draft, id: 'apr-next', detail: { ...draft.detail, text: 'New review' } },
      });
      await until(
        () =>
          [local, viewer].every((c) =>
            [draft.id, 'apr-next'].every((id) =>
              c.approvals.value.some((i) => i.id === id && i.state === 'rejected')
            )
          ),
        'both scoop reviews to finish'
      );
      await owner.release();
      return { held, events };
    },
    legacy
  );
  clean(result.events);
  assert.equal(result.held, 'pending');
});

test('a live approval stays private until scrubbed and keeps its membership across vault holds, refusals and retries', async (t) => {
  const marker = 'B2-live-requester';
  const page = await open(t, { hold: marker });
  const draft = item(
    'apr-live',
    'guest-message',
    { text: 'Review', attachments: [] },
    {
      requester: { kind: 'guest', name: `${marker} ${seed.value}` },
    }
  );
  const result = await staged(
    page,
    'a live approval across vault versions',
    async ({ draft, marker }) => {
      const { local, viewer, until, vault, owner, history, call } = b;
      const states = [local.approvals, viewer.approvals];
      const events = history(states);
      const row = (state) => state.value.find((item) => item.id === draft.id);
      await call('reply', { approve: draft });
      await until(() => vault.heldReplies || states.some(row), 'the held live requester');
      const early = states.map(row);
      vault.releaseReplies();
      await until(() => states.every(row), 'live approval on both devices');
      const ready = states.map((state) => row(state).requester.name);
      const batched = vault.log.some(
        (op) =>
          op.op === 'redact' &&
          op.texts.includes('Review') &&
          op.texts.includes(draft.requester.name)
      );
      const membership = [];
      const lateEvents = [];
      const retain = [];
      let fresh = false;
      if (!early.some(Boolean)) {
        for (const state of states)
          state.subscribe((items) => membership.push(items.some((item) => item.id === draft.id)));
        const placeholder = 'fnox_proxy_' + String(1).padStart(24, '0');
        vault.holdReplies(marker);
        vault.fail('redact', 'EINVAL', 'declined live requester', marker);
        vault.add({ kind: 'secret', name: 'EXTRA', value: marker, placeholder });
        vault.publish({ needed: true, version: vault.version });
        await until(
          () =>
            vault.errors.some((e) => e.message === 'declined live requester') &&
            (vault.heldReplies || membership.includes(false)),
          'the refused render'
        );
        const joined = await owner.connect({ readOnly: true });
        states.push(joined.approvals);
        const observe = (items) => lateEvents.push(items.find((i) => i.id === draft.id) ?? null);
        observe(joined.approvals.value);
        joined.approvals.subscribe(observe);
        vault.releaseReplies();
        if (!membership.includes(false)) {
          await until(
            () => states.every((state) => row(state)?.requester.name.startsWith(placeholder)),
            'the replacement after retry'
          );
          fresh = true;
          const next = 'same-stamp-review';
          vault.holdReplies(next);
          vault.fail('redact', 'EINVAL', 'declined without a new seal', next);
          await call('reply', {
            approve: { ...draft, id: 'apr-other', requester: { ...draft.requester, name: next } },
          });
          await until(
            () =>
              vault.errors.some((e) => e.message === 'declined without a new seal') &&
              vault.heldReplies,
            'the same-version retry'
          );
          retain.push(...states.map((state) => row(state)?.requester.name));
          vault.releaseReplies();
          await until(
            () => states.every((state) => state.value.some((i) => i.id === 'apr-other')),
            'the new approval'
          );
        }
        await joined.close();
      }
      await owner.release();
      return { early, ready, events, membership, fresh, batched, lateEvents, retain };
    },
    { draft, marker }
  );
  assert.ok(result.early.every((row) => !row));
  clean(result.events);
  assert.ok(
    result.membership.length && result.membership.every(Boolean),
    'a pending approval never disappears'
  );
  assert.equal(result.lateEvents[0]?.id, draft.id);
  assert.deepEqual(
    [result.lateEvents[0].kind, result.lateEvents[0].tier, result.lateEvents[0].state],
    ['guest-message', 'user', 'pending']
  );
  assert.equal(result.lateEvents[0].requester.name, 'waiting for the vault');
  assert.equal(result.lateEvents[0].detail.text, 'waiting for the vault');
  assert.ok(
    result.lateEvents.every((row) => row?.id === draft.id && !JSON.stringify(row).includes(marker))
  );
  assert.deepEqual(result.retain, Array(3).fill(result.lateEvents.at(-1).requester.name));
  assert.equal(result.fresh, true);
  assert.equal(result.batched, true);
  assert.deepEqual(result.ready, Array(2).fill(`${marker} ${seed.placeholder}`));
});

test('a guest proposal and a review being filed wait for unlock before asking the vault to scrub either message', async (t) => {
  const page = await open(t, { hold: 'Locked message' });
  const result = await staged(
    page,
    'review while locked',
    async (value) => {
      const { local, viewer, call, vault, owner, until, history } = b;
      const events = history([local.approvals, viewer.approvals]);
      const seat = {
        id: 'locked-seat',
        label: 'Guest',
        agentId: 'cone',
        expiresAt: null,
        gates: { messages: 'user', tools: 'user' },
      };
      await local.control.guestOpen(seat, BACKGROUND_CONTEXT);
      const guest = await connectGuest(
        await owner.port({ guest: { id: seat.id, label: seat.label } })
      );
      vault.welcome({ scrub: vault.pair, locked: true });
      await until(() => local.vault.value.locked === 'passkey', 'the passkey hold');
      const submitted = guest.propose({ text: 'Locked message A ' + value, requestId: 'first' });
      const filed = call('reply', {
        approve: {
          id: 'apr-locked',
          kind: 'guest-message',
          agentId: 'cone',
          tier: 'user',
          requester: { kind: 'guest', name: 'Guest' },
          detail: { text: 'Locked message B ' + value, attachments: [] },
        },
      });
      await guest.propose({ text: '', requestId: 'barrier' });
      await call('items');
      const early = vault.log.filter(
        (op) =>
          op.op === 'redact' && op.texts.some((text) => String(text).includes('Locked message'))
      ).length;
      vault.welcome({ scrub: vault.pair, locked: false });
      await until(() => vault.heldReplies, 'the admitted message');
      vault.releaseReplies();
      const proposal = await submitted;
      await filed;
      await until(
        () =>
          [local, viewer].every(
            (c) => c.approvals.value.filter((i) => i.kind === 'guest-message').length === 2
          ),
        'both reviewed messages'
      );
      const texts = local.approvals.value.map((i) => i.detail.text).sort();
      await guest.close();
      await owner.release();
      return { early, proposal, texts, events };
    },
    seed.value
  );
  assert.equal(result.early, 0);
  assert.equal(result.proposal.state, 'queued');
  assert.deepEqual(result.texts, [
    'Locked message A ' + seed.placeholder,
    'Locked message B ' + seed.placeholder,
  ]);
  clean(result.events);
});

test('owner and guest Always listings scrub decoded argument names and values without exposing or changing the match hash', async (t) => {
  const raw = JSON.stringify({ [seed.value]: { v: seed.value } });
  const rule = {
    approval: 'a-rule',
    tool: 'remembered-tool-name',
    argumentsHash: 'private-match-hash',
    arguments: raw,
    by: 'owner',
    at: 1,
  };
  const command = `true ${JSON.stringify(seed.value)}`;
  const args = JSON.stringify({ command });
  const exact = {
    ...rule,
    approval: 'exact',
    tool: 'bash',
    arguments: args,
    argumentsHash: createHash('sha256').update(args).digest('hex'),
  };
  const seat = {
    id: 'seat-b2',
    label: rule.tool,
    agentId: 'cone',
    createdAt: 1,
    expiresAt: null,
    gates: { tools: 'user', messages: 'off' },
    revoked: null,
    epoch: 1,
    alwaysTools: [rule],
  };
  const page = await open(t, {
    hold: seed.value,
    query: [
      ['persist', ROOT],
      ['step', JSON.stringify({ tool: { name: 'bash', args: { command } } })],
      ['step', JSON.stringify({ answer: 'Exact rule matched.' })],
    ],
    legacy: [
      ['directory', ROOT],
      ['owner-rule', JSON.stringify(rule)],
      ['owner-rule', JSON.stringify(exact)],
      ['seat', JSON.stringify(seat)],
    ],
  });
  const result = await staged(page, 'held rule listings', async () => {
    const { local, viewer, until, history, vault, owner } = b;
    const events = history([local.guests, viewer.guests]);
    let done = false;
    const listing = local.control.ownerAlways(BACKGROUND_CONTEXT).then((rows) => {
      done = true;
      return rows;
    });
    await until(() => vault.heldReplies || done, 'the listing read');
    const early = { done, local: local.guests.value, viewer: viewer.guests.value };
    vault.releaseReplies();
    const rows = await listing;
    await until(
      () => viewer.guests.value.find((s) => s.id === 'seat-b2')?.alwaysTools.length,
      'the guest rule'
    );
    const guest = viewer.guests.value[0].alwaysTools;
    const calls = () =>
      vault.log.filter((op) => op.op === 'redact' && op.texts.includes('remembered-tool-name'))
        .length;
    const before = calls();
    const connection = await connectGuest(
      await owner.port({ guest: { id: 'seat-b2', label: 'remembered-tool-name' } })
    );
    await until(() => viewer.guests.value[0]?.connected, 'the joined guest');
    const recounted = calls() - before;
    const present = [];
    for (const state of [viewer.guests, local.guests])
      state.subscribe((seats) => present.push(seats.some((seat) => seat.id === 'seat-b2')));
    const placeholder = 'fnox_proxy_' + String(2).padStart(24, '0');
    vault.holdReplies('remembered-tool-name');
    vault.add({ kind: 'secret', name: 'TOOL', value: 'remembered-tool-name', placeholder });
    vault.publish({ needed: true, version: vault.version });
    await until(() => vault.heldReplies, 'the guest rule after the stamp change');
    const joined = await owner.connect({ readOnly: true });
    const lateSeats = [joined.guests.value];
    joined.guests.subscribe((rows) => lateSeats.push(rows));
    vault.releaseReplies();
    await until(
      () =>
        [local, viewer, joined].every(
          (c) => c.guests.value[0]?.alwaysTools[0]?.tool === placeholder
        ),
      'the newly scrubbed rule'
    );
    await joined.close();
    await connection.close();
    await local.control.approvalPolicySet({ owner: { tools: 'user' } }, BACKGROUND_CONTEXT);
    await local.control.send(
      { text: 'Run the remembered call.', whenBusy: 'followUp', requestId: null, agentId: 'cone' },
      BACKGROUND_CONTEXT
    );
    const outcome = await until(
      () =>
        local.approvals.value.some((item) => item.kind === 'owner-tool')
          ? 'asked'
          : local.transcript.value.entries.some(
                (e) =>
                  e.kind === 'pi.assistant' &&
                  JSON.stringify(e.model).includes('Exact rule matched.')
              )
            ? 'matched'
            : null,
      'the exact private rule'
    );
    await owner.release();
    return { early, rows, guest, events, outcome, recounted, present, lateSeats };
  });
  assert.deepEqual(result.early, { done: false, local: [], viewer: [] });
  clean([...result.events, JSON.stringify(result.rows)]);
  const [masked] = result.lateSeats[0];
  assert.equal(masked.id, seat.id);
  assert.equal(masked.label, 'waiting for the vault');
  assert.equal(masked.alwaysTools[0].approval, rule.approval);
  assert.equal(masked.alwaysTools[0].tool, '"Arguments unavailable"');
  assert.equal(masked.alwaysTools[0].arguments, '"Arguments unavailable"');
  assert.ok(
    result.lateSeats.every(
      (rows) => rows[0]?.id === seat.id && !JSON.stringify(rows).includes(rule.tool)
    )
  );
  assert.equal(result.outcome, 'matched');
  assert.equal(result.recounted, 0, 'changing seat attendance did not redact an unchanged rule');
  assert.ok(result.present.length && result.present.every(Boolean), 'the seat stayed listed');
  for (const r of [...result.rows, ...result.guest]) {
    assert.equal(r.argumentsHash, undefined);
    assert.deepEqual(
      JSON.parse(r.arguments),
      r.approval === 'exact'
        ? { command: command.replace(seed.value, seed.placeholder) }
        : { [seed.placeholder]: { v: seed.placeholder } }
    );
  }
});

for (const mode of ['ok', 'refusal', 'frozen'])
  test(`tool handoff: ${mode} produces only a scrubbed reset or a fresh safe tool error`, async (t) => {
    const page = await open(t, { mode, hold: mode === 'refusal' ? null : seed.value });
    const result = await staged(
      page,
      'the tool handoff',
      async (mode) => {
        const { local, viewer, owner, vault, until, history } = b;
        const entries = (v) =>
          v?.entries.filter((e) => ['pi.reset', 'pi.tool-result'].includes(e.kind)) ?? [];
        const events = history([local.transcript, viewer.transcript], entries);
        if (mode === 'refusal')
          vault.fail('redact', 'EINVAL', 'declined fixture text', 'Result SEEDED-');
        const turn = local.prompt('Pass the note.');
        if (mode !== 'refusal') {
          await until(
            () => vault.heldReplies || entries(local.transcript.value).length,
            'held tool result'
          );
          vault.releaseReplies();
        }
        await turn;
        await until(
          () =>
            [local, viewer].every((c) =>
              entries(c.transcript.value).some(
                (e) => e.kind === 'pi.tool-result' && e.model?.[0]?.content?.[0]?.text
              )
            ),
          'tool result'
        );
        if (mode === 'ok')
          await until(
            () =>
              [local, viewer].every((c) =>
                entries(c.transcript.value).some(
                  (e) => e.kind === 'pi.reset' && e.model?.[0]?.content
                )
              ),
            'published handoff'
          );
        const records = entries(local.transcript.value);
        const raw = await local.control.entries({ agentId: null, limit: 20 }, BACKGROUND_CONTEXT);
        await owner.release();
        return { events, records, raw: entries(raw) };
      },
      mode
    );
    clean([...result.events, JSON.stringify(result.raw)]);
    const tool = result.records.find((e) => e.kind === 'pi.tool-result').model[0];
    const resets = result.records.filter((e) => e.kind === 'pi.reset');
    if (mode === 'ok') {
      assert.equal(tool.isError, false);
      assert.equal(resets.length, 1);
      assert.equal(resets[0].model[0].content, 'Carry ' + seed.placeholder);
    } else {
      assert.equal(tool.isError, true);
      assert.deepEqual(tool.content, [
        { type: 'text', text: 'The tool result could not be scrubbed.' },
      ]);
      assert.equal(resets.length, 0);
    }
  });

test('monitor scrubs argv before cutting the full command or narrowing it to a basename', async (t) => {
  const page = await open(t, { hold: 'MONITOR-ARG' });
  const result = await staged(
    page,
    'held monitor words',
    async (value) => {
      const { local, viewer, owner, kernel, vault, until, history } = b;
      const { attachKernel } = await import(
        '/node_modules/@ai-ecoverse/slicc-kernel/dist/index.js'
      );
      const k = await attachKernel(await kernel.connect());
      await k.spawn(['bash', '-c', 'sleep 100; true', 'MONITOR-ARG', 'x'.repeat(102) + value], {});
      const events = history([local.monitor, viewer.monitor], (v) => v?.processes ?? []);
      await local.control.monitorOpen(null, false, BACKGROUND_CONTEXT);
      const row = () =>
        local.monitor.value?.processes?.find((r) => r.command.includes('MONITOR-ARG'));
      await until(() => vault.heldReplies || row(), 'the held process list');
      const first = row()?.command ?? null;
      vault.releaseReplies();
      await until(row, 'the scrubbed process');
      const full = row();
      await until(
        () => viewer.monitor.value?.processes?.some((r) => r.pid === full.pid),
        'the narrowed process'
      );
      const short = viewer.monitor.value.processes.find((r) => r.pid === full.pid);
      const copies = () =>
        vault.log.filter((op) => op.op === 'redact' && op.texts.includes('MONITOR-ARG')).length;
      const before = copies();
      await k.spawn(['bash', '-c', 'sleep 100; true', 'SECOND-MONITOR-ROW'], {});
      await until(
        () => local.monitor.value.processes?.some((r) => r.command.includes('SECOND-MONITOR-ROW')),
        'the new process'
      );
      const repeated = copies() - before;
      const placeholder = 'fnox_proxy_' + String(3).padStart(24, '0');
      vault.add({ kind: 'secret', name: 'PROCESS', value: 'MONITOR-ARG', placeholder });
      vault.publish({ needed: true, version: vault.version });
      await until(
        () =>
          local.monitor.value.processes
            ?.find((r) => r.pid === full.pid)
            ?.command.includes(placeholder),
        'the re-rendered argv'
      );
      await owner.release();
      return { first, events, full, short, repeated };
    },
    seed.value
  );
  assert.equal(result.first, null);
  clean(result.events);
  assert.ok(result.full.command.includes(seed.placeholder.slice(0, 10)));
  assert.equal(result.short.command, 'bash');
  assert.equal(result.repeated, 0, 'a new process did not re-send unchanged argv');
});

test('a run notice scrubs its displayed source and paths while keeping duplicate detection on the original notice id', async (t) => {
  const idSeed = { name: 'NOTICE', value: 'SEEDED-VALUE-1', placeholder: proxyId(721) };
  const page = await open(t, { seed: idSeed, hold: idSeed.value, query: [['answer', 'Noted.']] });
  const result = await staged(
    page,
    'a held run notice',
    async (value) => {
      const { local, viewer, until, vault, owner, history } = b;
      const notices = (v) =>
        v?.entries
          .filter((e) => e.kind === 'pi.user')
          .map((e) => JSON.stringify(e.model))
          .filter((s) => s.includes('sudo-run')) ?? [];
      const events = history([local.transcript, viewer.transcript], notices);
      const event = {
        id: 'bios:' + value,
        phase: 'start',
        agentId: 'cone',
        command: 'a bare command',
        requestedAt: 1,
        at: 3,
        tags: ['slicc-clean:test'],
        stdout: '/out/' + value,
      };
      const sent = local.approvalRunNotice(event);
      await until(() => vault.heldReplies > 0, 'the held notice');
      const early = notices(local.transcript.value);
      vault.releaseReplies();
      await sent;
      await until(() => notices(viewer.transcript.value).length, 'the run notice');
      const shown = notices(viewer.transcript.value);
      const duplicate = await local.approvalRunNotice(event);
      await owner.release();
      return { shown, early, events, duplicate };
    },
    idSeed.value
  );
  assert.deepEqual(result.early, []);
  clean(result.events);
  assert.ok(result.shown[0].includes('bios:' + idSeed.placeholder));
  assert.ok(!result.shown[0].includes('a bare command'));
  assert.deepEqual(result.duplicate, {
    delivered: false,
    reason: 'This notice was already delivered.',
  });
});
