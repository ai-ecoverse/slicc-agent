import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const helpers = () => {
  window.until = (check, what = 'the sign-in state') =>
    when([...window.sources, every(100)], check, what);
  window.pageLogs = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
      window.pageLogs.push(
        args
          .map((arg) => {
            if (typeof arg === 'string') return arg;
            if (arg instanceof Error) return `${arg.message} ${arg.stack ?? ''}`;
            try {
              return JSON.stringify(arg);
            } catch {
              return String(arg);
            }
          })
          .join(' ')
      );
      original(...args);
    };
  }
  window.holds = [];
  window.bases = [];
  window.holding = 'held';
  window.basing = 'based';
  const owner = new BroadcastChannel('slicc-held');
  window.answerHold = (marker, type) => owner.postMessage({ type, marker });
  const Channel = BroadcastChannel;
  window.live = new Set();
  window.BroadcastChannel = class extends Channel {
    constructor(name) {
      super(name);
      if (name === 'slicc-held') window.live.add(this);
    }
    close() {
      window.live.delete(this);
      super.close();
    }
  };
  owner.onmessage = ({ data }) => {
    if (data.type === 'base') {
      window.bases.push({ ...data, opened: window.opens.length });
      if (window.basing === 'based') window.answerHold(data.marker, 'based');
      return;
    }
    window.holds.push({ ...data, href: window.opens.at(-1)?.popup.location.href });
    if (['held', 'none', 'unheld'].includes(window.holding))
      window.answerHold(data.marker, window.holding);
  };
  window.opens = [];
  window.nativeOpen = window.open.bind(window);
  window.open = (url, name) => {
    const popup = {
      closed: false,
      location: { href: url },
      close() {
        popup.closed = true;
      },
    };
    window.opens.push({ url, name, popup });
    return popup;
  };
  window.openSignIns = async (query) => {
    await import('/dist-test/page.js');
    stage('the kernel');
    const { bootKernel } = await import('/kernel.js');
    const kernel = await bootKernel();
    stage('the agent');
    let worker;
    const owner = await startAgent({
      worker: () => (worker = new Worker(`/dist-test/main-worker.js?${query}`, { type: 'module' })),
      kernel: { connect: () => kernel.connect() },
    });
    const post = (message, reply) => {
      const channel = new MessageChannel();
      const done = new Promise((resolve) => {
        channel.port1.onmessage = ({ data }) => resolve(data);
      });
      worker.postMessage({ ...message, [reply]: channel.port2 }, [channel.port2]);
      return done;
    };
    const connection = await owner.connect();
    const model = createAgentModel(connection, { storage: localStorage });
    window.sources = agentSources(connection, model);
    await model.agent.ready();
    const { settings } = model;
    await window.until(() => settings.providers().length > 0, 'the providers');
    const account = (id) => settings.accounts().find((entry) => entry.id === id);
    const signIn = async (id) => {
      const before = window.opens.length;
      let settled = false;
      const done = settings.connect(id, undefined, undefined, { method: 'sign-in' }).then(
        () => null,
        (error) => ({ name: error.name, message: error.message })
      );
      done.then(() => {
        settled = true;
      });
      await window.until(() => settled || window.opens.length > before, `the ${id} window`);
      return { done, opened: window.opens.length - before, popup: window.opens.at(-1)?.popup };
    };
    const shown = async (id) => {
      await window.until(() => account(id)?.signIn, `the ${id} sign-in`);
      return account(id);
    };
    const leaks = async () => {
      const worker = await post({}, 'logged');
      const seen = JSON.stringify({
        worker,
        page: window.pageLogs,
        transcript: model.agent.messages(),
        agents: model.agent.list(),
        accounts: settings.accounts(),
        providers: settings.providers(),
        models: settings.models(),
        storage: { ...localStorage },
      });
      return [...new Set(seen.match(/SECRET\d+VALUE/g) ?? [])];
    };
    return {
      owner,
      ...model,
      account,
      signIn,
      shown,
      leaks,
      device: (mode) => post({ device: mode }, 'deviced'),
      revoke: (token) => post({ revoke: token }, 'deviced'),
      killGrant: (name) => post({ killGrant: name }, 'deviced'),
      polls: () => post({}, 'deviced'),
      put: (record) => post({ seal: record }, 'sealed'),
      records: () => post({}, 'vaultRecords'),
      log: () => post({}, 'upstream'),
    };
  };
  window.reply = async (agent, modelId, text) => {
    agent.setModel(agent.active(), modelId);
    await window.until(
      () => agent.list().find((row) => row.id === agent.active())?.model === modelId,
      `the cone on ${modelId}`
    );
    stage(`the answer from ${modelId}`);
    const before = agent.messages().length;
    await agent.send(agent.active(), text);
    const parts = () =>
      agent
        .messages()
        .slice(before)
        .filter((message) => message.role === 'assistant')
        .flatMap((message) => message.parts ?? []);
    const answer = () =>
      parts().find((part) => (part.type === 'text' && part.text) || part.type === 'error');
    await window.until(answer, `the answer from ${modelId}`);
    const found = answer();
    return found?.type === 'text' ? found.text : `error: ${found?.message}`;
  };
};

const QUERY = 'registry&vault';
const record = (value) => `record=${encodeURIComponent(JSON.stringify(value))}`;

async function opened(t) {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  return page;
}

test('a Kimi sign-in opens its window in the click, shows the code, grants the token to the vault, and a turn uses it by placeholder', async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'a Kimi sign-in',
    async (query) => {
      const it = await window.openSignIns(query);
      const listed = Boolean(it.account('kimi-coding'));
      const offered = it.settings.providers().find((option) => option.id === 'kimi-coding');
      const started = await it.signIn('kimi-coding');
      const blank = started.popup.location.href;
      const shown = await it.shown('kimi-coding');
      const navigated = started.popup.location.href;
      await it.device('approve');
      const failure = await started.done;
      await window.until(() => it.account('kimi-coding')?.status === 'connected');
      const after = it.account('kimi-coding');
      const kimi = it.settings.models().find((entry) => entry.id.startsWith('kimi-coding/'));
      const reply = await window.reply(it.agent, kimi.id, 'Hello Kimi.');
      const { upstream } = await it.log();
      const records = await it.records();
      const result = {
        listed,
        offered: { auth: offered.auth, keyUrl: Boolean(offered.keyUrl) },
        opened: started.opened,
        blank,
        shown: {
          status: shown.status,
          auth: shown.auth,
          secret: shown.secret,
          signIn: shown.signIn,
        },
        navigated,
        failure,
        closed: started.popup.closed,
        after: {
          status: after.status,
          identity: after.identity,
          signIn: after.signIn ?? null,
        },
        reply,
        sent: upstream.filter((entry) => entry.url?.startsWith('https://api.kimi.com/')).at(-1)
          ?.authorization,
        sealed: records
          .filter((entry) => entry.name.startsWith('KIMI_API_KEY'))
          .map(({ kind, name, provider, source }) =>
            JSON.parse(JSON.stringify({ kind, name, provider, source }))
          ),
        leaks: await it.leaks(),
      };
      await it.owner.release();
      return result;
    },
    QUERY
  );
  assert.equal(seen.listed, false);
  assert.deepEqual(seen.offered, { auth: 'oauth', keyUrl: true });
  assert.equal(seen.opened, 1);
  assert.match(seen.blank, /^about:blank#slicc-sign-in-[0-9a-f-]{36}$/);
  assert.deepEqual(seen.shown, {
    status: 'signing-in',
    auth: 'oauth',
    secret: 'api-key',
    signIn: { url: 'https://www.kimi.com/device?user_code=CODE-0001', code: 'CODE-0001' },
  });
  assert.equal(seen.navigated, 'https://www.kimi.com/device?user_code=CODE-0001');
  assert.equal(seen.failure, null);
  assert.equal(seen.closed, true);
  assert.deepEqual(seen.after, { status: 'connected', identity: 'Signed in', signIn: null });
  assert.equal(seen.reply, 'From api.kimi.com.');
  assert.equal(seen.sent, 'Bearer kimi-coding-access-SECRET1VALUE');
  assert.deepEqual(seen.sealed, [
    { kind: 'model', name: 'KIMI_API_KEY', provider: 'kimi-coding', source: 'oauth:kimi-coding' },
    { kind: 'grant', name: 'KIMI_API_KEY_GRANT' },
  ]);
  assert.deepEqual(seen.leaks, []);
});

for (const answer of ['held', 'none']) {
  test(`a device sign-in opens its window on the held marker and sends it to the device page only once the owner answers ${answer}`, async (t) => {
    const page = await opened(t);
    const seen = await page.evaluate(
      async ({ query, answer }) => {
        const it = await window.openSignIns(query);
        window.holding = 'later';
        const started = await it.signIn('kimi-coding');
        const marked = started.popup.location.href;
        await window.until(() => window.holds.length === 1);
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const waiting = {
          href: started.popup.location.href,
          status: it.account('kimi-coding').status,
          signIn: it.account('kimi-coding').signIn ?? null,
        };
        const [asked] = window.holds;
        window.answerHold('another', answer);
        await new Promise((resolve) => setTimeout(resolve, 200));
        const other = started.popup.location.href;
        window.answerHold(asked.marker, answer);
        await window.until(() => started.popup.location.href.startsWith('https:'));
        const navigated = started.popup.location.href;
        const shown = (await it.shown('kimi-coding')).signIn;
        await it.device('approve');
        const failure = await started.done;
        const result = { marked, asked, waiting, other, navigated, shown, failure };
        await it.owner.release();
        return result;
      },
      { query: QUERY, answer }
    );
    assert.match(seen.marked, /^about:blank#slicc-sign-in-[0-9a-f-]{36}$/);
    assert.deepEqual(seen.asked, {
      type: 'hold',
      marker: seen.marked.slice('about:blank#slicc-sign-in-'.length),
      based: true,
      expect: 1,
      href: seen.marked,
    });
    assert.deepEqual(seen.waiting, { href: seen.marked, status: 'signing-in', signIn: null });
    assert.equal(seen.other, seen.marked);
    assert.equal(seen.navigated, 'https://www.kimi.com/device?user_code=CODE-0001');
    assert.deepEqual(seen.shown, {
      url: 'https://www.kimi.com/device?user_code=CODE-0001',
      code: 'CODE-0001',
    });
    assert.equal(seen.failure, null);
  });
}

test('a device sign-in asks the owner for a baseline before its window opens, then asks for the hold against that baseline', async (t) => {
  const page = await opened(t);
  const seen = await page.evaluate(async (query) => {
    const it = await window.openSignIns(query);
    window.basing = 'later';
    const done = it.settings
      .connect('kimi-coding', undefined, undefined, { method: 'sign-in' })
      .then(
        () => null,
        (error) => ({ name: error.name, message: error.message })
      );
    await window.until(() => window.bases.length === 1, 'the baseline ask');
    await new Promise((resolve) => setTimeout(resolve, 500));
    const [base] = window.bases;
    const waiting = { opens: window.opens.length, holds: window.holds.length };
    window.answerHold('another', 'based');
    await new Promise((resolve) => setTimeout(resolve, 200));
    const early = window.opens.length;
    window.answerHold(base.marker, 'based');
    await window.until(() => window.holds.length === 1, 'the hold ask');
    const [asked] = window.holds;
    const shown = await it.shown('kimi-coding');
    await it.device('approve');
    const failure = await done;
    const result = { base, waiting, early, asked, code: shown.signIn.code, failure };
    result.live = window.live.size;
    await it.owner.release();
    return result;
  }, QUERY);
  const { marker } = seen.base;
  assert.match(marker, /^[0-9a-f-]{36}$/);
  assert.deepEqual(seen, {
    base: { type: 'base', marker, opened: 0 },
    waiting: { opens: 0, holds: 0 },
    early: 0,
    asked: {
      type: 'hold',
      marker,
      based: true,
      expect: 1,
      href: `about:blank#slicc-sign-in-${marker}`,
    },
    code: 'CODE-0001',
    failure: null,
    live: 0,
  });
});

test('a device sign-in whose baseline goes unanswered still opens its window held, with a plain hold ask', async (t) => {
  const page = await opened(t);
  const seen = await page.evaluate(async (query) => {
    const it = await window.openSignIns(query);
    window.basing = 'silent';
    const begun = Date.now();
    const started = await it.signIn('kimi-coding');
    const waited = Date.now() - begun;
    await window.until(() => window.holds.length === 1, 'the hold ask');
    const [asked] = window.holds;
    await it.shown('kimi-coding');
    await it.device('approve');
    const failure = await started.done;
    const result = { waited, bases: window.bases.length, asked, failure };
    await it.owner.release();
    return result;
  }, QUERY);
  const { marker } = seen.asked;
  assert.ok(seen.waited >= 5500, `opened after ${seen.waited} ms`);
  assert.deepEqual(seen, {
    waited: seen.waited,
    bases: 1,
    asked: { type: 'hold', marker, href: `about:blank#slicc-sign-in-${marker}` },
    failure: null,
  });
});

test('Cancel while a device sign-in waits for its baseline opens no window, asks for no hold and leaves no channel open', async (t) => {
  const page = await opened(t);
  const seen = await page.evaluate(async (query) => {
    const it = await window.openSignIns(query);
    window.basing = 'later';
    const done = it.settings
      .connect('kimi-coding', undefined, undefined, { method: 'sign-in' })
      .then(
        () => null,
        (error) => ({ name: error.name, message: error.message })
      );
    await window.until(() => window.bases.length === 1, 'the baseline ask');
    it.settings.cancel('kimi-coding');
    const failure = await done;
    const live = window.live.size;
    window.answerHold(window.bases[0].marker, 'based');
    await new Promise((resolve) => setTimeout(resolve, 500));
    const result = {
      failure,
      live,
      opens: window.opens.length,
      holds: window.holds.length,
      signingIn: it.account('kimi-coding')?.status === 'signing-in',
      issued: (await it.polls()).issued,
    };
    await it.owner.release();
    return result;
  }, QUERY);
  assert.deepEqual(seen, {
    failure: { name: 'AbortError', message: 'The sign-in was cancelled.' },
    live: 0,
    opens: 0,
    holds: 0,
    signingIn: false,
    issued: 0,
  });
});

for (const holding of ['unheld', 'silent']) {
  test(`a device sign-in whose window the owner doesn't hold (${holding}) never sends the window anywhere, never shows the code and fails closed`, async (t) => {
    const page = await opened(t);
    const seen = await page.evaluate(
      async ({ query, holding }) => {
        const it = await window.openSignIns(query);
        window.holding = holding;
        const started = await it.signIn('kimi-coding');
        const marked = started.popup.location.href;
        let shown = false;
        const watch = setInterval(() => {
          if (it.account('kimi-coding')?.signIn) shown = true;
        }, 10);
        const failure = await started.done;
        clearInterval(watch);
        const result = {
          marked,
          failure,
          shown,
          closed: started.popup.closed,
          href: started.popup.location.href,
          signingIn: it.account('kimi-coding')?.status === 'signing-in',
          leaks: await it.leaks(),
        };
        await it.owner.release();
        return result;
      },
      { query: QUERY, holding }
    );
    assert.match(seen.marked, /^about:blank#slicc-sign-in-[0-9a-f-]{36}$/);
    assert.deepEqual(seen.failure, {
      name: 'Error',
      message: "SLICC couldn't protect the sign-in window. Try again.",
    });
    assert.equal(seen.shown, false);
    assert.equal(seen.closed, true);
    assert.equal(seen.href, seen.marked);
    assert.equal(seen.signingIn, false);
    assert.deepEqual(seen.leaks, []);
  });
}

test('a device sign-in whose window the owner refuses fails at once, even while the device code is still on its way', async (t) => {
  const page = await opened(t);
  const seen = await page.evaluate(async (query) => {
    const it = await window.openSignIns(query);
    await it.device('stall');
    window.holding = 'unheld';
    const started = await it.signIn('kimi-coding');
    const failure = await started.done;
    const result = {
      failure,
      closed: started.popup.closed,
      signingIn: it.account('kimi-coding')?.status === 'signing-in',
      issued: (await it.polls()).issued,
    };
    await it.owner.release();
    return result;
  }, QUERY);
  assert.deepEqual(seen, {
    failure: { name: 'Error', message: "SLICC couldn't protect the sign-in window. Try again." },
    closed: true,
    signingIn: false,
    issued: 0,
  });
});

test('Cancel ends a waiting sign-in at once, stops its polling, and a new sign-in starts clean', async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'a cancelled sign-in',
    async (query) => {
      const it = await window.openSignIns(query);
      const started = await it.signIn('kimi-coding');
      await it.shown('kimi-coding');
      while ((await it.polls()).polls === 0)
        await new Promise((resolve) => setTimeout(resolve, 50));
      it.settings.cancel('kimi-coding');
      const failure = await started.done;
      const after = it.account('kimi-coding');
      const { polls } = await it.polls();
      await new Promise((resolve) => setTimeout(resolve, 2500));
      const later = (await it.polls()).polls;
      const again = await it.signIn('kimi-coding');
      await it.shown('kimi-coding');
      await it.device('approve');
      const second = await again.done;
      const result = {
        failure,
        closed: started.popup.closed,
        after: { status: after.status, signIn: after.signIn ?? null },
        stopped: later === polls,
        second,
        status: it.account('kimi-coding').status,
        leaks: await it.leaks(),
      };
      await it.owner.release();
      return result;
    },
    QUERY
  );
  assert.deepEqual(seen.failure, { name: 'AbortError', message: 'The sign-in was cancelled.' });
  assert.equal(seen.closed, true);
  assert.deepEqual(seen.after, { status: 'disconnected', signIn: null });
  assert.equal(seen.stopped, true);
  assert.equal(seen.second, null);
  assert.equal(seen.status, 'connected');
  assert.deepEqual(seen.leaks, []);
});

test('a refused code reads "The sign-in was refused.", and a malformed token answer neither connects nor shows its token anywhere', async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'a refused code',
    async (query) => {
      const it = await window.openSignIns(query);
      await it.device('deny');
      const refused = await it.signIn('xai');
      const failure = await refused.done;
      const afterRefusal = it.account('xai');
      await it.device('malformed');
      const malformed = await it.signIn('kimi-coding');
      const broken = await malformed.done;
      const result = {
        failure,
        xai: { status: afterRefusal.status, signIn: afterRefusal.signIn ?? null },
        broken,
        kimi: it.account('kimi-coding').status,
        records: (await it.records()).map((entry) => entry.name),
        leaks: await it.leaks(),
      };
      await it.owner.release();
      return result;
    },
    QUERY
  );
  assert.deepEqual(seen.failure, { name: 'Error', message: 'The sign-in was refused.' });
  assert.deepEqual(seen.xai, { status: 'disconnected', signIn: null });
  assert.deepEqual(seen.broken, {
    name: 'Error',
    message: "The sign-in didn't finish. Try again.",
  });
  assert.equal(seen.kimi, 'disconnected');
  assert.deepEqual(seen.records, []);
  assert.deepEqual(seen.leaks, []);
});

test('a sign-in under a name that holds another provider’s key is refused with EEXIST’s sentence', async (t) => {
  const query = `${QUERY}&${record({
    kind: 'model',
    name: 'KIMI_API_KEY',
    provider: 'moonshotai',
    placeholder: 'fnox_proxy_moonshot',
    value: 'moonshot-key-0001',
  })}`;
  const page = await opened(t);
  const seen = await staged(
    page,
    'a sign-in under a taken name',
    async (given) => {
      const it = await window.openSignIns(given);
      await it.device('approve');
      const started = await it.signIn('kimi-coding');
      const failure = await started.done;
      const result = {
        failure,
        kimi: it.account('kimi-coding').status,
        records: (await it.records()).map(({ name, provider }) => ({ name, provider })),
        leaks: await it.leaks(),
      };
      await it.owner.release();
      return result;
    },
    query
  );
  assert.deepEqual(seen.failure, {
    name: 'Error',
    message: "This name holds another provider's key.",
  });
  assert.equal(seen.kimi, 'disconnected');
  assert.deepEqual(seen.records, [{ name: 'KIMI_API_KEY', provider: 'moonshotai' }]);
  assert.deepEqual(seen.leaks, []);
});

test('signing in again rotates the token under the same placeholder, and after invalid_grant the account is expired until a new sign-in', async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'a second sign-in',
    async (query) => {
      const it = await window.openSignIns(query);
      const placeholder = async () =>
        (await it.records()).find(
          (entry) => entry.kind === 'model' && entry.name === 'KIMI_API_KEY'
        )?.placeholder;
      const sent = async () =>
        (await it.log()).upstream
          .filter((entry) => entry.url?.startsWith('https://api.kimi.com/'))
          .at(-1)?.authorization;
      await it.device('approve');
      const first = await it.signIn('kimi-coding');
      await first.done;
      await window.until(() => it.account('kimi-coding')?.status === 'connected');
      const kimi = it.settings.models().find((entry) => entry.id.startsWith('kimi-coding/')).id;
      const one = await placeholder();
      await window.reply(it.agent, kimi, 'First.');
      const firstSent = await sent();
      const second = await it.signIn('kimi-coding');
      const rotated = await second.done;
      const two = await placeholder();
      await window.reply(it.agent, kimi, 'Second.');
      const secondSent = await sent();
      await it.revoke('kimi-coding-access-SECRET2VALUE');
      await it.killGrant('KIMI_API_KEY');
      const expiredReply = await window.reply(it.agent, kimi, 'Third.');
      await window.until(() => it.account('kimi-coding')?.status === 'expired');
      const expired = it.account('kimi-coding');
      const third = await it.signIn('kimi-coding');
      const renewed = await third.done;
      await window.until(() => it.account('kimi-coding')?.status === 'connected');
      const fourth = await window.reply(it.agent, kimi, 'Fourth.');
      const result = {
        same: one === two && typeof one === 'string',
        firstSent,
        rotated,
        secondSent,
        expiredReply: expiredReply.startsWith('error:'),
        expired: { status: expired.status, auth: expired.auth },
        renewed,
        fourth,
        fourthSent: await sent(),
        models: (await it.records()).filter((entry) => entry.kind === 'model').length,
        leaks: await it.leaks(),
      };
      await it.owner.release();
      return result;
    },
    QUERY
  );
  assert.equal(seen.same, true);
  assert.equal(seen.firstSent, 'Bearer kimi-coding-access-SECRET1VALUE');
  assert.equal(seen.rotated, null);
  assert.equal(seen.secondSent, 'Bearer kimi-coding-access-SECRET2VALUE');
  assert.equal(seen.expiredReply, true);
  assert.deepEqual(seen.expired, { status: 'expired', auth: 'oauth' });
  assert.equal(seen.renewed, null);
  assert.equal(seen.fourth, 'From api.kimi.com.');
  assert.equal(seen.fourthSent, 'Bearer kimi-coding-access-SECRET3VALUE');
  assert.equal(seen.models, 1);
  assert.deepEqual(seen.leaks, []);
});

test('xAI keeps API-key entry next to sign-in, and a sign-in over a pasted key keeps its placeholder', async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'an xAI sign-in over a key',
    async (query) => {
      const it = await window.openSignIns(query);
      await it.put({
        kind: 'model',
        name: 'XAI_API_KEY',
        provider: 'xai',
        placeholder: 'fnox_proxy_xai_pasted',
        value: 'xai-pasted-key-0001',
        source: 'settings',
      });
      const before = window.opens.length;
      await it.settings.connect('xai', undefined, undefined, { method: 'key' });
      const keyed = { opened: window.opens.length - before, ...it.account('xai') };
      const started = await it.signIn('xai');
      const shown = await it.shown('xai');
      await it.device('approve');
      const failure = await started.done;
      await window.until(() => it.account('xai')?.identity === 'Signed in');
      const records = (await it.records()).filter((entry) => entry.name.startsWith('XAI_API_KEY'));
      const result = {
        keyed: { opened: keyed.opened, status: keyed.status, identity: keyed.identity },
        shown: shown.signIn,
        failure,
        records: records.map(({ kind, name, placeholder, source }) =>
          JSON.parse(JSON.stringify({ kind, name, placeholder, source }))
        ),
        leaks: await it.leaks(),
      };
      await it.owner.release();
      return result;
    },
    QUERY
  );
  assert.deepEqual(seen.keyed, { opened: 0, status: 'connected', identity: 'API key' });
  assert.deepEqual(seen.shown, {
    url: 'https://accounts.x.ai/device?user_code=CODE-0001',
    code: 'CODE-0001',
  });
  assert.equal(seen.failure, null);
  assert.deepEqual(seen.records, [
    {
      kind: 'model',
      name: 'XAI_API_KEY',
      placeholder: 'fnox_proxy_xai_pasted',
      source: 'oauth:xai',
    },
    { kind: 'grant', name: 'XAI_API_KEY_GRANT', placeholder: 'fnox_proxy_xai_grant' },
  ]);
  assert.deepEqual(seen.leaks, []);
});

test('a ChatGPT sign-in seals the account id as a setting, and a turn sends the token and chatgpt-account-id', async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'a ChatGPT sign-in',
    async (query) => {
      const it = await window.openSignIns(query);
      const offered = it.settings.providers().find((option) => option.id === 'openai-codex');
      const started = await it.signIn('openai-codex');
      const shown = await it.shown('openai-codex');
      await it.device('approve');
      const failure = await started.done;
      await window.until(() => it.account('openai-codex')?.status === 'connected');
      const codex = () =>
        it.settings.models().filter((entry) => entry.id.startsWith('openai-codex/'));
      await window.until(() => codex().length > 0);
      const preferred = codex()
        .filter((entry) => entry.default)
        .map((entry) => entry.id);
      const reply = await window.reply(it.agent, preferred[0], 'Hello ChatGPT.');
      const turn = (await it.log()).upstream.find((entry) =>
        entry.url?.startsWith('https://chatgpt.com/')
      );
      const sealed = (await it.records()).find((entry) => entry.name === offered.vaultName);
      const result = {
        offered: { name: offered.name, auth: offered.auth, keyUrl: offered.keyUrl ?? null },
        secret: shown.secret ?? null,
        shown: shown.signIn,
        failure,
        preferred,
        reply,
        account: turn?.account,
        authorization: turn?.authorization?.replace(/^(Bearer e2e\.)[^.]+\./, '$1….'),
        settings: sealed?.settings,
        leaks: await it.leaks(),
      };
      await it.owner.release();
      return result;
    },
    QUERY
  );
  assert.deepEqual(seen.offered, { name: 'ChatGPT', auth: 'oauth', keyUrl: null });
  assert.equal(seen.secret, null);
  assert.deepEqual(seen.shown, { url: 'https://auth.openai.com/codex/device', code: 'CODE-0001' });
  assert.equal(seen.failure, null);
  assert.deepEqual(seen.preferred, ['openai-codex/gpt-6.1-sol']);
  assert.equal(seen.reply, 'From chatgpt.com.');
  assert.equal(seen.account, 'acct-e2e-0001');
  assert.equal(seen.authorization, 'Bearer e2e.….SECRET1VALUE');
  assert.deepEqual(seen.settings, { CHATGPT_ACCOUNT_ID: 'acct-e2e-0001' });
  assert.deepEqual(seen.leaks, []);
});

test('a GitHub Copilot sign-in exchanges in the worker, seals its plan as a setting, and the exchange and the turn carry pi-ai’s Copilot User-Agent', async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'a GitHub Copilot sign-in',
    async (query) => {
      const it = await window.openSignIns(query);
      const offered = it.settings.providers().find((option) => option.id === 'github-copilot');
      const started = await it.signIn('github-copilot');
      const shown = await it.shown('github-copilot');
      await it.device('approve');
      const failure = await started.done;
      await window.until(() => it.account('github-copilot')?.status === 'connected');
      const copilot = () =>
        it.settings.models().filter((entry) => entry.id.startsWith('github-copilot/'));
      await window.until(() => copilot().length > 0);
      const preferred = copilot()
        .filter((entry) => entry.default)
        .map((entry) => entry.id);
      const reply = await window.reply(
        it.agent,
        'github-copilot/gemini-4-carbon',
        'Hello Copilot.'
      );
      const { upstream } = await it.log();
      const github = upstream.filter((entry) => /github(copilot)?\.com\//.test(entry.url ?? ''));
      const turn = github.find((entry) => entry.url.endsWith('/chat/completions'));
      const sealed = (await it.records()).find((entry) => entry.name === offered.vaultName);
      const again = await it.signIn('github-copilot');
      await it.shown('github-copilot');
      const resigned = await again.done;
      const result = {
        resigned,
        offered: {
          name: offered.name,
          auth: offered.auth,
          keyUrl: offered.keyUrl ?? null,
          corsFree: offered.needs ?? null,
        },
        secret: shown.secret ?? null,
        shown: shown.signIn,
        failure,
        preferred,
        offeredModels: copilot().map((entry) => entry.id),
        reply,
        calls: github.map((entry) => `${entry.method ?? 'POST'} ${entry.url}`),
        agents: [...new Set(github.map((entry) => entry.agent))],
        authorization: turn?.authorization,
        settings: sealed?.settings,
        leaks: await it.leaks(),
      };
      await it.owner.release();
      return result;
    },
    QUERY
  );
  assert.deepEqual(seen.offered, {
    name: 'GitHub Copilot',
    auth: 'oauth',
    keyUrl: null,
    corsFree: 'cors-free-transport',
  });
  assert.equal(seen.secret, null);
  assert.deepEqual(seen.shown, { url: 'https://github.com/login/device', code: 'CODE-0001' });
  assert.equal(seen.failure, null);
  assert.deepEqual(seen.preferred, ['github-copilot/gemini-4-carbon']);
  assert.deepEqual(seen.offeredModels, ['github-copilot/gemini-4-carbon']);
  assert.equal(seen.reply, 'From api.business.githubcopilot.com.');
  assert.deepEqual(seen.calls.slice(0, 2), [
    'POST https://github.com/login/device/code',
    'POST https://github.com/login/oauth/access_token',
  ]);
  assert.ok(seen.calls.includes('GET https://api.github.com/copilot_internal/v2/token'));
  assert.ok(seen.calls.includes('GET https://api.business.githubcopilot.com/models'));
  assert.equal(seen.calls.at(-1), 'POST https://api.business.githubcopilot.com/chat/completions');
  assert.deepEqual(seen.agents, ['GitHubCopilotChat/0.35.0']);
  assert.match(
    seen.authorization,
    /^Bearer tid=e2e;proxy-ep=proxy\.business\.githubcopilot\.com;sig=SECRET\d+VALUE$/
  );
  assert.deepEqual(seen.settings, {
    COPILOT_ENDPOINT: 'business',
    COPILOT_MODELS_1: 'gemini-4-carbon',
  });
  assert.equal(seen.resigned, null);
  assert.deepEqual(seen.leaks, []);
});

const copilotSignIn = async (query) => {
  const it = await window.openSignIns(query);
  const started = await it.signIn('github-copilot');
  await it.shown('github-copilot');
  await it.device('approve');
  const failure = await started.done;
  await window.until(() => it.account('github-copilot')?.status === 'connected');
  const copilot = () =>
    it.settings.models().filter((entry) => entry.id.startsWith('github-copilot/'));
  await window.until(() => copilot().length > 0);
  const sealed = (await it.records()).find((entry) => entry.name === 'COPILOT_GITHUB_TOKEN');
  const result = {
    failure,
    models: copilot().map((entry) => entry.id),
    preferred: copilot()
      .filter((entry) => entry.default)
      .map((entry) => entry.id),
    settings: sealed?.settings,
    leaks: await it.leaks(),
  };
  await it.owner.release();
  return result;
};

const copilotBoot = async (query) => {
  const it = await window.openSignIns(query);
  await window.until(() => it.account('github-copilot')?.status === 'connected');
  const copilot = () =>
    it.settings.models().filter((entry) => entry.id.startsWith('github-copilot/'));
  await window.until(() => copilot().length > 0);
  const result = {
    cone: it.agent.list().find((row) => row.id === it.agent.active())?.model,
    models: copilot().map((entry) => entry.id),
    preferred: copilot()
      .filter((entry) => entry.default)
      .map((entry) => entry.id),
    leaks: await it.leaks(),
  };
  await it.owner.release();
  return result;
};

const copilotRecord = (settings) =>
  record({
    kind: 'model',
    name: 'COPILOT_GITHUB_TOKEN',
    provider: 'github-copilot',
    placeholder: 'fnox_proxy_github_copilot_signin',
    value: 'tid=e2e;proxy-ep=proxy.business.githubcopilot.com;sig=SECRET7VALUE',
    source: 'oauth:github-copilot',
    settings,
  });

test('a GitHub Copilot sign-in keeps the models its account offers, and Settings offers and prefers only those', async (t) => {
  const page = await opened(t);
  const offers = JSON.stringify(['gpt-6.1-sol', 'gemini-4-carbon', 'not-in-the-catalog']);
  const seen = await staged(
    page,
    'a GitHub Copilot sign-in with some models',
    copilotSignIn,
    `${QUERY}&copilot-models=${encodeURIComponent(offers)}`
  );
  assert.equal(seen.failure, null);
  assert.deepEqual(seen.models, ['github-copilot/gemini-4-carbon', 'github-copilot/gpt-6.1-sol']);
  assert.deepEqual(seen.preferred, ['github-copilot/gemini-4-carbon']);
  assert.deepEqual(seen.settings, {
    COPILOT_ENDPOINT: 'business',
    COPILOT_MODELS_1: 'gpt-6.1-sol,gemini-4-carbon,not-in-the-catalog',
  });
  assert.deepEqual(seen.leaks, []);
});

test('after a reload, a GitHub Copilot account’s kept models limit its choices and the default model', async (t) => {
  const page = await opened(t);
  const settings = {
    COPILOT_ENDPOINT: 'business',
    COPILOT_MODELS_1: 'gpt-6.1-sol,gemini-4-carbon',
  };
  const seen = await staged(
    page,
    'a GitHub Copilot account with kept models',
    copilotBoot,
    `${QUERY}&boot-default&${copilotRecord(settings)}`
  );
  assert.equal(seen.cone, 'github-copilot/gemini-4-carbon');
  assert.deepEqual(seen.models, ['github-copilot/gemini-4-carbon', 'github-copilot/gpt-6.1-sol']);
  assert.deepEqual(seen.preferred, ['github-copilot/gemini-4-carbon']);
  assert.deepEqual(seen.leaks, []);
});

test('a GitHub Copilot account without known models keeps the whole catalog and its preferred default', async (t) => {
  const page = await opened(t);
  const booted = await staged(
    page,
    'a GitHub Copilot account without kept models',
    copilotBoot,
    `${QUERY}&boot-default&${copilotRecord({ COPILOT_ENDPOINT: 'business' })}`
  );
  assert.equal(booted.cone, 'github-copilot/claude-sonnet-5.5');
  assert.ok(booted.models.length > 2);
  assert.ok(booted.models.includes('github-copilot/gemini-4-carbon'));
  assert.deepEqual(booted.preferred, ['github-copilot/claude-sonnet-5.5']);
  assert.deepEqual(booted.leaks, []);
});

test('a GitHub Copilot sign-in whose account names no models keeps the whole catalog and its preferred default', async (t) => {
  const page = await opened(t);
  const signed = await staged(
    page,
    'a GitHub Copilot sign-in without picker models',
    copilotSignIn,
    `${QUERY}&copilot-models=${encodeURIComponent('[]')}`
  );
  assert.equal(signed.failure, null);
  assert.ok(signed.models.length > 2);
  assert.ok(signed.models.includes('github-copilot/gemini-4-carbon'));
  assert.ok(signed.models.includes('github-copilot/gpt-6.1-sol'));
  assert.deepEqual(signed.preferred, ['github-copilot/claude-sonnet-5.5']);
  assert.deepEqual(signed.settings, { COPILOT_ENDPOINT: 'business' });
  assert.deepEqual(signed.leaks, []);
});

test('Settings shows an xAI sign-in’s code and its page link while the account is signing in', async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'the xAI sign-in in Settings',
    async (query) => {
      await import('/node_modules/@ai-ecoverse/slicc-spectrum/dist/slicc-ui.js');
      const it = await window.openSignIns(query);
      const find = (root, selector) => {
        const found = root.querySelector(selector);
        if (found) return found;
        for (const node of root.querySelectorAll('*'))
          if (node.shadowRoot) {
            const inner = find(node.shadowRoot, selector);
            if (inner) return inner;
          }
        return null;
      };
      const settings = document.createElement('slicc-settings');
      settings.model = it;
      document.body.append(settings);
      const started = await it.signIn('xai');
      const account = await it.shown('xai');
      const details = () => find(settings.shadowRoot, '[data-sign-in]');
      await window.until(details, 'the sign-in details');
      const block = details();
      const result = {
        status: account.status,
        code: block?.querySelector('[data-id="sign-in-code"]')?.textContent.trim() ?? null,
        links: [...(block?.querySelectorAll('a[data-action="open-sign-in"]') ?? [])].map(
          (link) => link.href
        ),
      };
      await it.device('approve');
      result.failure = await started.done;
      await it.owner.release();
      return result;
    },
    QUERY
  );
  assert.equal(seen.status, 'signing-in');
  assert.equal(seen.code, 'CODE-0001');
  assert.deepEqual(seen.links, ['https://accounts.x.ai/device?user_code=CODE-0001']);
  assert.equal(seen.failure, null);
});

const OPENROUTER_QUERY = `${QUERY}&vault-release=1.33.0`;

const openrouterPage = () => {
  window.openrouterAnswer = async (started, answer) => {
    await window.until(
      () => started.popup.location.href.startsWith('https://openrouter.ai/'),
      'the OpenRouter page'
    );
    const authorize = new URL(started.popup.location.href);
    const state = authorize.searchParams.get('state');
    const remembered = localStorage.getItem(`slicc-mcp-oauth:${state}`);
    const callback = new BroadcastChannel('slicc-mcp-oauth');
    callback.postMessage({ code: 'or-code-e2e', state: 'another sign-in' });
    callback.postMessage({ ...answer, state });
    const failure = await started.done;
    callback.close();
    return { authorize, state, remembered, failure };
  };
};

test('an OpenRouter sign-in sends its window to OpenRouter with a PKCE challenge, exchanges the code its callback hands back, keeps the key in the vault and a turn uses it by placeholder', async (t) => {
  const page = await opened(t);
  await page.init(openrouterPage);
  await page.goto('/');
  const seen = await staged(
    page,
    'an OpenRouter sign-in',
    async (query) => {
      const it = await window.openSignIns(query);
      const offered = it.settings.providers().find((option) => option.id === 'openrouter');
      const started = await it.signIn('openrouter');
      const shown = await it.shown('openrouter');
      const { authorize, state, remembered, failure } = await window.openrouterAnswer(started, {
        code: 'or-code-e2e',
      });
      await window.until(() => it.account('openrouter')?.status === 'connected');
      const after = it.account('openrouter');
      const chosen = it.settings
        .models()
        .find((entry) => entry.id.startsWith('openrouter/') && entry.default);
      const reply = await window.reply(it.agent, chosen.id, 'Hello OpenRouter.');
      const { upstream } = await it.log();
      const exchanges = upstream.filter(
        (entry) => entry.url === 'https://openrouter.ai/api/v1/auth/keys'
      );
      const verifier = exchanges[0]?.exchange.code_verifier ?? '';
      const digest = new Uint8Array(
        await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
      );
      const challenge = btoa(String.fromCharCode(...digest))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
      const records = await it.records();
      const result = {
        offered: { auth: offered.auth, keyUrl: Boolean(offered.keyUrl) },
        opened: started.opened,
        shown: {
          status: shown.status,
          auth: shown.auth,
          secret: shown.secret,
          signIn: shown.signIn,
        },
        href: authorize.href,
        authorize: {
          at: `${authorize.origin}${authorize.pathname}`,
          params: [...authorize.searchParams.keys()].sort(),
          callback: authorize.searchParams.get('callback_url'),
          method: authorize.searchParams.get('code_challenge_method'),
          label: authorize.searchParams.get('key_label'),
        },
        origin: location.origin,
        state: /^[0-9a-f]{64}$/.test(state),
        remembered,
        forgotten: localStorage.getItem(`slicc-mcp-oauth:${state}`),
        failure,
        closed: started.popup.closed,
        after: { status: after.status, identity: after.identity, signIn: after.signIn ?? null },
        exchanges: exchanges.map(({ method, exchange }) => ({
          method,
          code: exchange.code,
          challengeMethod: exchange.code_challenge_method,
        })),
        pkce: challenge === authorize.searchParams.get('code_challenge'),
        reply,
        sent: upstream
          .filter((entry) => entry.url?.startsWith('https://openrouter.ai/api/v1/chat/'))
          .at(-1)?.authorization,
        sealed: records
          .filter((entry) => entry.name.startsWith('OPENROUTER_API_KEY'))
          .map(({ kind, name, provider, source }) =>
            JSON.parse(JSON.stringify({ kind, name, provider, source }))
          ),
        leaks: await it.leaks(),
      };
      await it.owner.release();
      return result;
    },
    OPENROUTER_QUERY
  );
  assert.deepEqual(seen.offered, { auth: 'oauth', keyUrl: true });
  assert.equal(seen.opened, 1);
  assert.deepEqual(seen.shown, {
    status: 'signing-in',
    auth: 'oauth',
    secret: 'api-key',
    signIn: { url: seen.href },
  });
  assert.deepEqual(seen.authorize, {
    at: 'https://openrouter.ai/auth',
    params: ['callback_url', 'code_challenge', 'code_challenge_method', 'key_label', 'state'],
    callback: `${seen.origin}/oauth/mcp-callback`,
    method: 'S256',
    label: 'SLICC',
  });
  assert.equal(seen.state, true);
  assert.equal(seen.remembered, 'OpenRouter');
  assert.equal(seen.forgotten, null);
  assert.equal(seen.failure, null);
  assert.equal(seen.closed, true);
  assert.deepEqual(seen.after, { status: 'connected', identity: 'API key', signIn: null });
  assert.deepEqual(seen.exchanges, [
    { method: 'POST', code: 'or-code-e2e', challengeMethod: 'S256' },
  ]);
  assert.equal(seen.pkce, true);
  assert.equal(seen.reply, 'From openrouter.ai.');
  assert.equal(seen.sent, 'Bearer sk-or-v1-SECRET1VALUE');
  assert.deepEqual(seen.sealed, [
    {
      kind: 'model',
      name: 'OPENROUTER_API_KEY',
      provider: 'openrouter',
      source: 'oauth:openrouter',
    },
  ]);
  assert.deepEqual(seen.leaks, []);
});

test('an OpenRouter denial, which carries no state, refuses the sign-in whose window it lands in, and a stateless error in another window hands nothing over', async (t) => {
  const page = await opened(t);
  await page.evaluate(async (query) => {
    window.it = await window.openSignIns(query);
  }, OPENROUTER_QUERY);
  for (const name of ['bound', 'stray'])
    await page.send('Runtime.evaluate', {
      expression: `window.${name} = window.nativeOpen('about:blank', 'or-${name}'), null`,
      userGesture: true,
    });
  const seen = await staged(page, 'an OpenRouter denial', async () => {
    const { it, bound, stray } = window;
    const fake = window.open;
    window.open = (url, name) => {
      window.open = fake;
      let href = url;
      const popup = {
        closed: false,
        get sessionStorage() {
          return bound.sessionStorage;
        },
        location: {
          get href() {
            return href;
          },
          set href(value) {
            href = value;
            if (!value.startsWith('https://')) bound.location.href = value;
          },
        },
        close() {
          popup.closed = true;
          bound.close();
        },
      };
      window.opens.push({ url, name, popup });
      return popup;
    };
    const started = await it.signIn('openrouter');
    await window.until(
      () => started.popup.location.href.startsWith('https://openrouter.ai/'),
      'the OpenRouter page'
    );
    const state = new URL(started.popup.location.href).searchParams.get('state');
    const shown = (win) => win.document?.querySelector('main')?.dataset.state;
    const denial =
      '/dist/oauth/mcp-callback.html?error=access_denied&error_description=The+user+denied+access';
    stray.location.href = `${denial}#stay`;
    await window.until(
      () => shown(stray) && shown(stray) !== 'signing-in',
      'the stray callback page'
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    const strayed = {
      page: shown(stray),
      title: stray.document.querySelector('h1').textContent,
      status: it.account('openrouter').status,
      remembered: localStorage.getItem(`slicc-mcp-oauth:${state}`),
    };
    stray.close();
    bound.location.href = `${denial}#stay`;
    const failure = await Promise.race([
      started.done,
      new Promise((resolve) => setTimeout(() => resolve('still signing in'), 10000)),
    ]);
    await window.until(
      () => bound.closed || (shown(bound) && shown(bound) !== 'signing-in'),
      'the bound callback page'
    );
    const result = {
      bound: state === bound.sessionStorage?.getItem('slicc-sign-in-state') ? 'kept' : 'used',
      strayed,
      failure,
      after: {
        status: it.account('openrouter').status,
        signIn: it.account('openrouter').signIn ?? null,
      },
      forgotten: localStorage.getItem(`slicc-mcp-oauth:${state}`),
      records: (await it.records()).map((entry) => entry.name),
      leaks: await it.leaks(),
    };
    await it.owner.release();
    return result;
  });
  assert.deepEqual(seen.strayed, {
    page: 'failed',
    title: 'Nothing to sign in',
    status: 'signing-in',
    remembered: 'OpenRouter',
  });
  assert.deepEqual(seen.failure, { name: 'Error', message: 'The sign-in was refused.' });
  assert.equal(seen.bound, 'used');
  assert.deepEqual(seen.after, { status: 'disconnected', signIn: null });
  assert.equal(seen.forgotten, null);
  assert.deepEqual(seen.records, []);
  assert.deepEqual(seen.leaks, []);
});

test('an OpenRouter sign-in whose code the exchange refuses reads "The sign-in was refused." and keeps nothing', async (t) => {
  const page = await opened(t);
  await page.init(openrouterPage);
  await page.goto('/');
  const seen = await staged(
    page,
    'a refused OpenRouter exchange',
    async (query) => {
      const it = await window.openSignIns(query);
      const bad = await window.openrouterAnswer(await it.signIn('openrouter'), {
        code: 'or-code-stale',
      });
      const { upstream } = await it.log();
      const result = {
        bad: bad.failure,
        status: it.account('openrouter').status,
        exchanges: upstream
          .filter((entry) => entry.url === 'https://openrouter.ai/api/v1/auth/keys')
          .map((entry) => entry.exchange.code),
        records: (await it.records()).map((entry) => entry.name),
        leaks: await it.leaks(),
      };
      await it.owner.release();
      return result;
    },
    OPENROUTER_QUERY
  );
  assert.deepEqual(seen.bad, { name: 'Error', message: 'The sign-in was refused.' });
  assert.equal(seen.status, 'disconnected');
  assert.deepEqual(seen.exchanges, ['or-code-stale']);
  assert.deepEqual(seen.records, []);
  assert.deepEqual(seen.leaks, []);
});

test('an OpenRouter sign-in with a vault older than its sign-in asks to update SLICC before its window reaches OpenRouter', async (t) => {
  const page = await opened(t);
  const seen = await staged(
    page,
    'an OpenRouter sign-in with an older vault',
    async (query) => {
      const it = await window.openSignIns(query);
      const started = await it.signIn('openrouter');
      const failure = await started.done;
      const { upstream } = await it.log();
      const result = {
        failure,
        href: started.popup.location.href,
        closed: started.popup.closed,
        status: it.account('openrouter')?.status ?? null,
        exchanges: upstream.filter((entry) => entry.url?.startsWith('https://openrouter.ai/')),
        records: (await it.records()).map((entry) => entry.name),
      };
      await it.owner.release();
      return result;
    },
    `${QUERY}&vault-release=1.32.5`
  );
  assert.deepEqual(seen.failure, {
    name: 'Error',
    message: 'This sign-in needs a newer SLICC vault: update SLICC.',
  });
  assert.match(seen.href, /^about:blank#slicc-sign-in-[0-9a-f-]{36}$/);
  assert.equal(seen.closed, true);
  assert.notEqual(seen.status, 'connected');
  assert.deepEqual(seen.exchanges, []);
  assert.deepEqual(seen.records, []);
});

test('an OpenRouter sign-in the vault has no sign-in for asks to update SLICC and keeps nothing', async (t) => {
  const page = await opened(t);
  await page.init(openrouterPage);
  await page.goto('/');
  const seen = await staged(
    page,
    'an OpenRouter sign-in the vault refuses',
    async (query) => {
      const it = await window.openSignIns(query);
      const { failure } = await window.openrouterAnswer(await it.signIn('openrouter'), {
        code: 'or-code-e2e',
      });
      const result = {
        failure,
        status: it.account('openrouter').status,
        records: (await it.records()).map((entry) => entry.name),
        leaks: await it.leaks(),
      };
      await it.owner.release();
      return result;
    },
    `${OPENROUTER_QUERY}&vault-sign-ins=${encodeURIComponent(JSON.stringify(['xai']))}`
  );
  assert.deepEqual(seen.failure, {
    name: 'Error',
    message: 'This sign-in needs a newer SLICC vault: update SLICC.',
  });
  assert.equal(seen.status, 'disconnected');
  assert.deepEqual(seen.records, []);
  assert.deepEqual(seen.leaks, []);
});
