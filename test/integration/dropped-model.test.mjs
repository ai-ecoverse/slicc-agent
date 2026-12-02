import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const RECORD = encodeURIComponent(
  JSON.stringify({
    kind: 'model',
    name: 'FAUX_API_KEY',
    provider: 'faux',
    placeholder: 'fnox_proxy_faux',
    value: 'faux-model-key-0001',
  })
);
const STORE = 'persist=/.slicc/dropped-model';
const GONE = "This conversation's model (faux/faux-2) is no longer available.";

const helpers = () => {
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
  window.deep = (selector) => find(document, selector);
  window.bootAgent = async (query) => {
    const spectrum = '/node_modules/@ai-ecoverse/slicc-spectrum/dist';
    await import(`${spectrum}/slicc-ui.js`);
    const { createDummyModel } = await import(`${spectrum}/slicc-dummy.js`);
    await import('/dist-test/page.js');
    stage('the kernel');
    const { bootKernel } = await import('/kernel.js');
    const kernel = await bootKernel();
    stage('the agent');
    const owner = await startTracked({
      worker: () => new Worker(`/dist-test/main-worker.js?${query}`, { type: 'module' }),
      kernel: { connect: () => kernel.connect() },
    });
    const connection = await owner.connect();
    const model = createAgentModel(connection, { storage: localStorage });
    const app = document.createElement('slicc-app');
    app.style.cssText = 'display:block;width:1280px;height:800px';
    document.body.style.margin = '0';
    document.body.append(app);
    const dummy = createDummyModel({ storage: localStorage });
    delete dummy.notices;
    delete dummy.tabs;
    delete dummy.approvals;
    app.model = { ...dummy, ...model };
    await customElements.whenDefined('slicc-app');
    await model.agent.ready();
    const { agent, settings } = model;
    const until = (check, what) => when(agentSources(connection, model), check, what);
    await until(() => settings.accounts().some((account) => account.id === 'faux'), 'the account');
    await settings.connect('faux');
    await until(
      () => settings.accounts().find((account) => account.id === 'faux')?.status === 'connected',
      'the account connected'
    );
    const row = () => agent.list().find((entry) => entry.id === agent.active());
    window.dropped = { owner, agent, settings, until, row };
  };
  window.cards = () =>
    [...(window.deep('slicc-chat')?.shadowRoot?.querySelectorAll('.error-card') ?? [])].map(
      (card) => ({
        text: card.textContent.replace(/\s+/g, ' ').trim(),
        actions: [...card.querySelectorAll('[data-action]')].map((node) => node.dataset.action),
      })
    );
};

async function boot(page, query) {
  await page.goto('/');
  await page.evaluate(helpers);
  await staged(page, 'the agent', (query) => window.bootAgent(query), query);
}

test('a conversation whose model the catalog dropped ends its turn with an error that names the model and offers the model picker, and answers once another model is picked', async (t) => {
  const page = await chrome.page(t);
  await boot(page, ['model=faux-1', 'model=faux-2', 'vault', `record=${RECORD}`, STORE].join('&'));
  await staged(page, 'the cone on faux-2', async () => {
    const { owner, agent, until, row } = window.dropped;
    agent.setModel(agent.active(), 'faux/faux-2');
    await until(() => row()?.model === 'faux/faux-2', 'the cone on faux/faux-2');
    await owner.release();
  });

  await boot(
    page,
    ['model=faux-1', 'vault', `record=${RECORD}`, STORE, 'answer=Answered%20on%20faux-1.'].join('&')
  );
  const error = await staged(page, 'a turn on the dropped model', async () => {
    const { agent, until, row } = window.dropped;
    await until(() => row()?.model === 'faux/faux-2', 'the stored model');
    await agent.send(agent.active(), 'Hello there.');
    return until(
      () =>
        agent.messages().find((message) => message.role === 'system' && message.kind === 'error'),
      'the error'
    );
  });
  assert.equal(error.title, GONE, JSON.stringify(error));
  assert.equal(error.text, 'Pick another model.');
  assert.equal(error.action, 'change-model');
  assert.equal(error.account, undefined);
  const card = await page.until(() =>
    window.cards().find((item) => item.text.includes('model (faux/faux-2) is no longer'))
  );
  assert.match(card.text, /Pick another model\./);
  assert.deepEqual(card.actions, ['change-model']);

  const answer = await staged(page, 'a turn on another model', async () => {
    const { owner, agent, until, row } = window.dropped;
    agent.setModel(agent.active(), 'faux/faux-1');
    await until(() => row()?.model === 'faux/faux-1', 'the cone on faux/faux-1');
    await agent.send(agent.active(), 'And now?');
    const reply = await until(
      () =>
        agent
          .messages()
          .filter((message) => message.role === 'assistant')
          .flatMap((message) => message.parts ?? [])
          .find((part) => part.type === 'text')?.text,
      'the answer'
    );
    const errors = agent
      .messages()
      .filter((message) => message.role === 'system' && message.kind === 'error').length;
    await owner.release();
    return { reply, errors };
  });
  assert.deepEqual(answer, { reply: 'Answered on faux-1.', errors: 1 });
  assert.deepEqual(page.errors, []);
});
