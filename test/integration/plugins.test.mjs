import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';
import { FAL_HOST, FAL_PLUGIN, FAL_SKILLS, FAL_URL } from './fixtures/fal-plugin.mjs';

const chrome = await launch();
after(() => chrome.close());

const PLUGINS = '/home/.agents/plugins';
const SPEC = (file) => `https://agent-plugins.org/schemas/1.1.0/${file}.schema.json`;
const CALLBACK = 'https://seven.test/oauth/mcp-callback';
const ECHO = "return await tools.mcp__fal__echo({ text: 'from fal' });";
const ECHOES = Array.from({ length: 3 }, () => [
  { tool: { name: 'codemode', args: { code: ECHO } } },
  { answer: 'Done.' },
]).flat();
const READY = Array.from({ length: 4 }, () => 'answer=Ready.');
const SIGN_IN = [
  'vault',
  `oauth=${encodeURIComponent(JSON.stringify({ document: true, registers: false, resource: '/mcp-relay' }))}`,
  `redirect=${encodeURIComponent(CALLBACK)}`,
];

const helpers = () => {
  const owner = new BroadcastChannel('slicc-held');
  owner.onmessage = ({ data }) => {
    if (data?.type === 'base' || data?.type === 'hold')
      owner.postMessage({ type: data.type === 'base' ? 'based' : 'held', marker: data.marker });
  };
  window.opens = [];
  window.open = (url) => {
    const popup = {
      closed: false,
      location: { href: url },
      close: () => {
        popup.closed = true;
      },
    };
    window.opens.push(popup);
    return popup;
  };
  window.write = async (path, text) => {
    let dir = await navigator.storage.getDirectory();
    const parts = path.split('/').filter(Boolean);
    const name = parts.pop();
    for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
    const writable = await (await dir.getFileHandle(name, { create: true })).createWritable();
    await writable.write(text);
    await writable.close();
  };
  window.plant = async (dir, files) => {
    for (const [path, text] of Object.entries(files)) await window.write(`${dir}/${path}`, text);
  };
  window.start = async (query) => {
    const { bootKernel } = await import('/kernel.js');
    await import('/dist-test/page.js');
    window.kernel = await bootKernel();
    const owner = await startAgent({
      worker: () =>
        (window.worker = new Worker(`/dist-test/main-worker.js?${query}`, { type: 'module' })),
      kernel: { connect: () => window.kernel.connect() },
    });
    window.connection = await owner.connect();
    window.model = createAgentModel(window.connection, { storage: localStorage });
    window.agent = window.model.agent;
    await window.agent.ready();
  };
  const ask = (key) =>
    new Promise((resolve) => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = ({ data }) => resolve(data);
      window.worker.postMessage({ [key]: port2 }, [port2]);
    });
  window.wire = () => ask('wire');
  window.requests = () => ask('requests');
  window.authorize = () => {
    const { port1, port2 } = new MessageChannel();
    const url = window.opens.at(-1).location.href;
    const answered = new Promise((resolve) => {
      port1.onmessage = ({ data }) => resolve(data);
    });
    window.worker.postMessage({ authorize: { url, port: port2 } }, [port2]);
    return answered;
  };
  window.rows = () =>
    window.connection.settings.state.value.accounts.filter(({ group }) => group === 'mcp');
  window.row = (id) => window.rows().find((account) => account.id === id);
  window.skills = () => window.connection.commands.value.filter(({ kind }) => kind === 'skill');
  window.licks = () =>
    window.agent
      .messages()
      .filter((message) => message.role === 'lick')
      .map(({ title, text }) => ({ title, text }));
  window.tools = () =>
    window.agent
      .messages()
      .flatMap((message) => message.parts ?? [])
      .filter((part) => part.type === 'tool')
      .map(({ tool }) => ({ name: tool.name, status: tool.status, output: tool.output }));
  window.cat = async (path) => (await window.kernel.run(['cat', path])).stdout;
  window.find = (root, selector) => {
    const found = root.querySelector(selector);
    if (found) return found;
    for (const node of root.querySelectorAll('*'))
      if (node.shadowRoot) {
        const inner = window.find(node.shadowRoot, selector);
        if (inner) return inner;
      }
    return null;
  };
  window.signIn = (id) => {
    window.signing = window.model.settings.connect(id).then(
      () => 'ok',
      (error) => error.message
    );
  };
  window.signedIn = async () => {
    const { location } = await window.authorize();
    const back = new URL(location).searchParams;
    new BroadcastChannel('slicc-mcp-oauth').postMessage({
      code: back.get('code'),
      state: back.get('state'),
      iss: back.get('iss'),
    });
    return window.signing;
  };
};

const query = (...parts) =>
  parts
    .map((part) =>
      typeof part === 'string' ? part : `step=${encodeURIComponent(JSON.stringify(part))}`
    )
    .join('&');

async function boot(t, trees, ...parts) {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  await page.evaluate(async (trees) => {
    for (const [dir, files] of Object.entries(trees)) await window.plant(dir, files);
  }, trees);
  await staged(page, 'the agent', (q) => window.start(q), query(...parts));
  return page;
}

async function echoed(page) {
  await page.within(60000, () => !window.agent.busy(window.agent.active()));
  await page.evaluate(() => window.agent.send(window.agent.active(), 'Make some media.'));
  await page.within(60000, () =>
    window.tools().some(({ output }) => /echo: from fal/.test(output ?? ''))
  );
  return page.evaluate(() =>
    window.tools().find(({ output }) => /echo: from fal/.test(output ?? ''))
  );
}

const plugin = (manifest, extra = {}) => ({ 'plugin.json': JSON.stringify(manifest), ...extra });
const skillFile = (name, description) =>
  `---\nname: ${name}\ndescription: ${description}\n---\nBody of ${name}.\n`;

test('a spec plugin: its immediate skills load as plugin skills, and its streamable-http server is seeded off until it is turned on', async (t) => {
  const notes = plugin(
    { $schema: SPEC('plugin'), name: 'notes', version: '1.2.0', homepage: 'https://notes.test' },
    {
      'skills/summarize/SKILL.md': skillFile('summarize', 'Summarize the notes.'),
      'skills/group/deeper/SKILL.md': skillFile('deeper', 'Never loaded: too deep.'),
      'skills/README.txt': 'not a skill',
      'mcp.json': JSON.stringify({
        $schema: SPEC('mcp'),
        mcpServers: {
          notes: {
            type: 'streamable-http',
            url: 'https://mcp.test/mcp',
            headers: { 'X-Tenant': 'public' },
          },
        },
      }),
    }
  );
  const page = await boot(t, { [`${PLUGINS}/notes`]: notes }, 'relay=mcp.test', ...READY);
  await page.within(
    60000,
    () => window.row('mcp:notes') && window.skills().some(({ name }) => name === 'skill:summarize')
  );
  const before = await page.evaluate(async () => ({
    row: window.row('mcp:notes'),
    shown: window.model.settings.accounts().find(({ id }) => id === 'mcp:notes'),
    skills: window.skills().filter(({ source }) => source === 'plugin'),
    wire: (await window.wire()).filter((url) => new URL(url).host === 'mcp.test'),
  }));
  assert.equal(before.row.state, 'off');
  assert.equal(before.row.plugin, 'notes');
  assert.equal(before.row.auth, 'oauth');
  assert.equal(before.row.identity, 'mcp.test');
  assert.equal(before.shown.state, 'disabled');
  assert.deepEqual(before.shown.origin, { kind: 'plugin', name: 'notes' });
  assert.equal(before.shown.status, 'disconnected');
  assert.deepEqual(before.skills, [
    {
      name: 'skill:summarize',
      description: 'Summarize the notes.',
      kind: 'skill',
      source: 'plugin',
      plugin: { name: 'notes', version: '1.2.0' },
    },
  ]);
  assert.deepEqual(before.wire, []);
  await page.evaluate(() =>
    window.connection.settings.connect('mcp:notes', null, null, BACKGROUND_CONTEXT)
  );
  await page.within(60000, () => window.row('mcp:notes')?.state === 'connected');
  const state = JSON.parse(
    await page.evaluate(() => window.cat('/home/.pi/agent/mcp-plugins.json'))
  );
  assert.deepEqual(state.on, [
    {
      plugin: 'notes',
      server: 'notes',
      config: { url: 'https://mcp.test/mcp', headers: { 'X-Tenant': 'public' } },
    },
  ]);
});

test('the fal vendor plugin end to end: its skills are in <available_skills>, its fal server is off, and turning it on connects it so its tools reach the agent', async (t) => {
  const page = await boot(t, { [`${PLUGINS}/fal-ai`]: FAL_PLUGIN }, `relay=${FAL_HOST}`, ...ECHOES);
  await page.within(
    60000,
    () =>
      window.row('mcp:fal') &&
      window.skills().filter(({ source }) => source === 'plugin').length === 2
  );
  const before = await page.evaluate(async () => ({
    row: window.row('mcp:fal'),
    skills: window.skills().filter(({ source }) => source === 'plugin'),
    wire: (await window.wire()).filter((url) => new URL(url).host === 'mcp.fal.test'),
    url: await window.connection.settings.serverUrl('mcp:fal', BACKGROUND_CONTEXT),
  }));
  assert.deepEqual(
    { state: before.row.state, plugin: before.row.plugin, identity: before.row.identity },
    { state: 'off', plugin: 'fal-ai', identity: FAL_HOST }
  );
  assert.equal(before.url, FAL_URL);
  assert.deepEqual(
    before.skills.map(({ name, description, plugin }) => [name, description, plugin]),
    Object.entries(FAL_SKILLS).map(([name, description]) => [
      `skill:${name}`,
      description,
      { name: 'fal-ai', version: '0.0.1-fixture' },
    ])
  );
  assert.deepEqual(before.wire, []);
  await page.evaluate(() =>
    window.connection.settings.connect('mcp:fal', null, null, BACKGROUND_CONTEXT)
  );
  await page.within(60000, () => window.row('mcp:fal')?.state === 'connected');
  const tool = await echoed(page);
  assert.deepEqual({ name: tool.name, status: tool.status }, { name: 'codemode', status: 'done' });
  const prompts = await page.evaluate(() => window.requests());
  const location = `${PLUGINS}/fal-ai/skills/fal-media/SKILL.md`;
  assert.ok(
    prompts.some(
      (text) =>
        text.includes('<available_skills>') &&
        text.includes(
          `<skill name=\\"fal-media\\" location=\\"${location}\\">${FAL_SKILLS['fal-media']}</skill>`
        )
    ),
    'the fal skills reach the model'
  );
});

test('turning the fal plugin server on through the spectrum adapter, then signing in on the faux OAuth server, connects it, and its tools reach the agent', async (t) => {
  const page = await boot(
    t,
    { [`${PLUGINS}/fal-ai`]: FAL_PLUGIN },
    `relay=${FAL_HOST}`,
    ...SIGN_IN,
    ...ECHOES
  );
  await page.within(60000, () => window.row('mcp:fal')?.state === 'off');
  assert.deepEqual(
    await page.evaluate(async () =>
      (await window.wire()).filter((url) => url.includes('mcp.fal.test'))
    ),
    []
  );
  await page.evaluate(() => window.model.settings.connect('mcp:fal'));
  await page.within(60000, () => window.row('mcp:fal')?.state === 'needs-auth');
  assert.equal(await page.evaluate(() => window.opens.length), 0);
  await page.evaluate(() => window.signIn('mcp:fal'));
  await page.within(60000, () => window.opens.at(-1)?.location.href.includes('/authorize'));
  assert.equal(await page.evaluate(() => window.signedIn()), 'ok');
  await page.within(60000, () => window.row('mcp:fal')?.state === 'connected');
  assert.equal((await echoed(page)).status, 'done');
  assert.equal((await page.evaluate(() => window.row('mcp:fal'))).plugin, 'fal-ai');
});

test("spectrum's Settings shows an installed plugin server off with Turn on and its plugin but no Remove; Turn on turns it on without a sign-in, and Turn off turns it off again", async (t) => {
  const page = await boot(
    t,
    { [`${PLUGINS}/fal-ai`]: FAL_PLUGIN },
    `relay=${FAL_HOST}`,
    ...SIGN_IN,
    ...READY
  );
  await page.within(60000, () => window.row('mcp:fal')?.state === 'off');
  await page.evaluate(async () => {
    await import('/node_modules/@ai-ecoverse/slicc-spectrum/dist/slicc-ui.js');
    const settings = window.model.settings;
    window.calls = [];
    for (const name of ['connect', 'disconnect']) {
      const method = settings[name].bind(settings);
      settings[name] = (...args) => {
        window.calls.push([name, ...args]);
        return method(...args);
      };
    }
    const view = document.createElement('slicc-settings');
    view.model = window.model;
    document.body.append(view);
    const element = () => window.find(view.shadowRoot, '.account[data-id="mcp:fal"]');
    window.account = () => settings.accounts().find(({ id }) => id === 'mcp:fal');
    window.click = (action) => element().querySelector(`[data-action="${action}"]`).click();
    window.shown = () => {
      const row = element();
      return (
        row && {
          state: row.querySelector('.state')?.textContent.trim(),
          origin: row.querySelector('[data-origin="plugin"]')?.textContent.trim(),
          actions: [...row.querySelectorAll('[data-action]')].map(({ dataset }) => dataset.action),
        }
      );
    };
  });
  await page.within(60000, () => window.shown()?.state);
  const off = await page.evaluate(() => ({ account: window.account(), shown: window.shown() }));
  assert.deepEqual(
    { state: off.account.state, status: off.account.status, origin: off.account.origin },
    { state: 'disabled', status: 'disconnected', origin: { kind: 'plugin', name: 'fal-ai' } }
  );
  assert.equal(off.account.plugin, undefined);
  assert.deepEqual(off.shown, {
    state: 'Off',
    origin: '\u00b7 From the plugin fal-ai',
    actions: ['enable-server'],
  });
  await page.evaluate(() => window.click('enable-server'));
  await page.within(60000, () => window.shown()?.state === 'Needs sign-in');
  const on = await page.evaluate(async () => ({
    calls: window.calls,
    row: window.row('mcp:fal'),
    shown: window.shown(),
    opens: window.opens.length,
    state: JSON.parse(await window.cat('/home/.pi/agent/mcp-plugins.json')),
  }));
  assert.deepEqual(on.calls, [['connect', 'mcp:fal']]);
  assert.equal(on.row.state, 'needs-auth');
  assert.equal(on.opens, 0);
  assert.deepEqual(on.shown.actions, ['connect', 'disable-server']);
  assert.deepEqual(
    on.state.on.map(({ plugin, server }) => [plugin, server]),
    [['fal-ai', 'fal']]
  );
  await page.evaluate(() => window.signIn('mcp:fal'));
  await page.within(60000, () => window.opens.at(-1)?.location.href.includes('/authorize'));
  assert.equal(await page.evaluate(() => window.signedIn()), 'ok');
  await page.within(60000, () => window.shown()?.state === 'Connected');
  assert.deepEqual(await page.evaluate(() => window.shown().actions), ['disable-server']);
  await page.evaluate(() => {
    window.calls = [];
    window.click('disable-server');
  });
  await page.within(60000, () => window.shown()?.state === 'Off');
  const after = await page.evaluate(async () => ({
    calls: window.calls,
    row: window.row('mcp:fal'),
    account: window.account(),
    shown: window.shown(),
    state: JSON.parse(await window.cat('/home/.pi/agent/mcp-plugins.json')),
  }));
  assert.deepEqual(after.calls, [['disconnect', 'mcp:fal']]);
  assert.equal(after.row.state, 'off');
  assert.deepEqual(
    { state: after.account.state, status: after.account.status },
    { state: 'disabled', status: 'disconnected' }
  );
  assert.deepEqual(after.shown, {
    state: 'Off',
    origin: '\u00b7 From the plugin fal-ai',
    actions: ['enable-server'],
  });
  assert.deepEqual(after.state.on, []);
});

test("a plugin server whose name mcp.json also has is skipped with a problem lick, and mcp.json's server is the one listed", async (t) => {
  const own = JSON.stringify({
    mcpServers: { fal: { url: 'https://own.test/mcp', enabled: false } },
  });
  const page = await boot(
    t,
    { [`${PLUGINS}/fal-ai`]: FAL_PLUGIN, '/home/.pi/agent': { 'mcp.json': own } },
    ...READY
  );
  await page.within(60000, () => window.row('mcp:fal')?.identity === 'own.test');
  await page.within(60000, () =>
    window.licks().some(({ text }) => /mcp\.json has a server of this name/.test(text))
  );
  const seen = await page.evaluate(() => ({
    row: window.row('mcp:fal'),
    lick: window.licks().find(({ text }) => /mcp\.json has a server of this name/.test(text)),
    skills: window.skills().filter(({ source }) => source === 'plugin').length,
  }));
  assert.equal(seen.row.plugin, undefined);
  assert.equal(seen.row.state, 'disabled');
  assert.equal(seen.lick.title, 'MCP config problem: server "fal"');
  assert.equal(seen.skills, 2);
  const removed = await page.evaluate(() => window.model.settings.removeServer('mcp:fal'));
  assert.deepEqual(removed, { ok: true });
  await page.within(60000, () => window.row('mcp:fal')?.plugin === 'fal-ai');
  const refused = await page.evaluate(() => window.model.settings.removeServer('mcp:fal'));
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'not-found');
  assert.match(refused.reason, /Agent Plugin fal-ai.*uninstall the plugin/);
});

test('a stdio server in a plugin is skipped with a problem lick, and the plugin keeps its other server and its skills', async (t) => {
  const tools = plugin(
    { $schema: SPEC('plugin'), name: 'tools' },
    {
      'skills/run/SKILL.md': skillFile('run', 'Run the tools.'),
      'mcp.json': JSON.stringify({
        $schema: SPEC('mcp'),
        mcpServers: {
          local: { type: 'stdio', command: './bin/server', args: ['--data', '${PLUGIN_DATA}'] },
          remote: { type: 'streamable-http', url: 'https://remote.test/mcp' },
        },
      }),
    }
  );
  const page = await boot(t, { [`${PLUGINS}/tools`]: tools }, ...READY);
  await page.within(60000, () =>
    window.licks().some(({ title }) => title === 'MCP config problem: server "local", field type')
  );
  await page.within(60000, () => window.row('mcp:remote')?.state === 'off');
  const seen = await page.evaluate(() => ({
    lick: window
      .licks()
      .find(({ title }) => title === 'MCP config problem: server "local", field type'),
    rows: window.rows().map(({ id }) => id),
    skills: window.skills().map(({ name }) => name),
  }));
  assert.match(seen.lick.text, /stdio servers need slicc-kernel#68/);
  assert.deepEqual(seen.rows, ['mcp:remote']);
  assert.ok(seen.skills.includes('skill:run'));
});

test('an invalid plugin.json rejects only that plugin with a problem lick: its skills and servers stay out, and the agent and other plugins still work', async (t) => {
  const broken = plugin(
    { $schema: SPEC('plugin'), name: 'Broken_Name' },
    {
      'skills/hidden/SKILL.md': skillFile('hidden', 'Never loaded.'),
      'mcp.json': JSON.stringify({
        $schema: SPEC('mcp'),
        mcpServers: { hidden: { type: 'streamable-http', url: 'https://hidden.test/mcp' } },
      }),
    }
  );
  const fine = plugin(
    { $schema: SPEC('plugin'), name: 'fine', homepageUrl: 'https://fine.test' },
    { 'skills/ok/SKILL.md': skillFile('ok', 'Still loads.') }
  );
  const page = await boot(
    t,
    { [`${PLUGINS}/broken`]: broken, [`${PLUGINS}/fine`]: fine },
    ...Array.from({ length: 4 }, () => 'answer=Still here.')
  );
  await page.within(60000, () =>
    ['broken', 'fine'].every((name) =>
      window
        .licks()
        .some(
          ({ title }) => title === `Agent Plugin problem: ~/.agents/plugins/${name}/plugin.json`
        )
    )
  );
  await page.within(60000, () => window.skills().some(({ name }) => name === 'skill:ok'));
  const seen = await page.evaluate(async () => {
    await window.agent.send(window.agent.active(), 'Hello?');
    return {
      licks: window.licks().filter(({ title }) => title.startsWith('Agent Plugin problem')),
      skills: window.skills().map(({ name }) => name),
      rows: window.rows().map(({ id }) => id),
    };
  });
  assert.match(
    seen.licks.find(({ title }) => title.endsWith('broken/plugin.json')).text,
    /^name must be .*, so the plugin is skipped$/
  );
  assert.match(
    seen.licks.find(({ title }) => title.endsWith('fine/plugin.json')).text,
    /homepageUrl isn't an Agent Plugins 1\.1\.0 field, so it is ignored/
  );
  assert.ok(!seen.skills.includes('skill:hidden'));
  assert.deepEqual(seen.rows, []);
  await page.within(60000, () =>
    window.agent.messages().some((message) => JSON.stringify(message).includes('Still here.'))
  );
});

test('removing the fal plugin folder removes its skills and its connected server, and leaves mcp.json alone', async (t) => {
  const own = JSON.stringify({
    mcpServers: { other: { url: 'https://other.test/mcp', enabled: false } },
  });
  const page = await boot(
    t,
    { [`${PLUGINS}/fal-ai`]: FAL_PLUGIN, '/home/.pi/agent': { 'mcp.json': own } },
    `relay=${FAL_HOST}`,
    ...READY
  );
  await page.within(60000, () => window.row('mcp:fal')?.state === 'off');
  await page.evaluate(() =>
    window.connection.settings.connect('mcp:fal', null, null, BACKGROUND_CONTEXT)
  );
  await page.within(60000, () => window.row('mcp:fal')?.state === 'connected');
  await page.evaluate(() => window.kernel.run(['rm', '-rf', '/home/.agents/plugins/fal-ai']));
  await page.within(
    60000,
    () => !window.row('mcp:fal') && !window.skills().some(({ source }) => source === 'plugin')
  );
  const seen = await page.evaluate(async () => ({
    rows: window.rows().map(({ id }) => id),
    file: await window.cat('/home/.pi/agent/mcp.json'),
  }));
  assert.deepEqual(seen.rows, ['mcp:other']);
  assert.equal(seen.file, own);
});
