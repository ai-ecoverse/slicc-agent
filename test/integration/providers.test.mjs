import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { launch } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const helpers = () => {
  window.until = async (check, tries = 500) => {
    for (let n = 0; n < tries && !check(); n++) await new Promise((r) => setTimeout(r, 20));
    return check();
  };
  window.openRegistry = async (query) => {
    const { bootKernel } = await import('/kernel.js');
    await import('/dist-test/page.js');
    const kernel = await bootKernel();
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
    const model = createAgentModel(await owner.connect(), { storage: localStorage });
    await model.agent.ready();
    return {
      owner,
      ...model,
      route: (traits) => post({ traits }, 'routed'),
      put: (record) => post({ seal: record }, 'sealed'),
      unput: (name) => post({ unseal: name }, 'sealed'),
      log: () => post({}, 'upstream'),
    };
  };
  window.reply = async (agent, modelId, text) => {
    agent.setModel(agent.active(), modelId);
    await window.until(
      () => agent.list().find((row) => row.id === agent.active())?.model === modelId
    );
    const before = agent.messages().length;
    await agent.send(agent.active(), text);
    const answer = () =>
      agent
        .messages()
        .slice(before)
        .filter((message) => message.role === 'assistant')
        .flatMap((message) => message.parts ?? [])
        .find((part) => part.type === 'text' && part.text)?.text;
    await window.until(answer, 1000);
    return answer() ?? JSON.stringify(agent.messages().slice(before));
  };
};

const QUERY = 'registry&vault';

test('an API-key provider is offered, added with its key in the vault, answers a turn with that key, and is removed', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const seen = await page.evaluate(async (query) => {
    const { owner, settings, agent, put, unput, log } = await window.openRegistry(query);
    await window.until(() => settings.providers().length > 0);
    const offered = settings.providers();
    const before = settings.accounts().map((account) => account.id);
    const groq = offered.find((option) => option.id === 'groq');
    const nvidia = offered.find((option) => option.id === 'nvidia');
    const zai = offered.find((option) => option.id === 'zai');
    const zaiCodingCn = offered.find((option) => option.id === 'zai-coding-cn');
    const ids = () => settings.accounts().map((account) => account.id);
    await put({
      kind: 'model',
      name: groq.vaultName,
      provider: 'groq',
      placeholder: 'fnox_proxy_groq',
      value: 'gsk-groq-key-0001',
    });
    await settings.connect('groq');
    await window.until(
      () => settings.accounts().find((account) => account.id === 'groq')?.status === 'connected'
    );
    const added = settings.accounts().find((account) => account.id === 'groq');
    const groqReply = await window.reply(agent, 'groq/openai/gpt-oss-120b', 'Hello Groq.');
    await put({
      kind: 'model',
      name: nvidia.vaultName,
      provider: 'nvidia',
      placeholder: 'fnox_proxy_nvidia',
      value: 'nvapi-key-0001',
    });
    await settings.connect('nvidia');
    await window.until(
      () => settings.accounts().find((account) => account.id === 'nvidia')?.status === 'connected'
    );
    const nvidiaAccount = settings.accounts().find((account) => account.id === 'nvidia');
    const nvidiaReply = await window.reply(
      agent,
      'nvidia/nvidia/nemotron-3-ultra-550b-a55b',
      'Hello NVIDIA.'
    );
    const { upstream, vault } = await log();
    await unput(groq.vaultName);
    settings.disconnect('groq');
    await window.until(
      () => settings.accounts().find((account) => account.id === 'groq')?.status === 'disconnected'
    );
    const disconnected = ids();
    await settings.remove('groq');
    await window.until(() => !ids().includes('groq'));
    const result = {
      before,
      groq,
      nvidia,
      zai,
      zaiCodingCn,
      openCode: ['opencode', 'opencode-go'].map(
        (id) => offered.find((entry) => entry.id === id).description
      ),
      added,
      nvidiaAccount,
      groqReply,
      nvidiaReply,
      upstream,
      registered: vault
        .filter((entry) => entry.op === 'endpoints')
        .flatMap((entry) => entry.model ?? []),
      disconnected,
      after: ids(),
      stillOffered: settings.providers().some((option) => option.id === 'groq'),
    };
    await owner.release();
    return result;
  }, QUERY);
  assert.ok(!seen.before.includes('groq') && !seen.before.includes('nvidia'));
  assert.ok(seen.before.includes('amazon-bedrock') && seen.before.includes('adobe'));
  assert.equal(seen.groq.auth, 'api-key');
  assert.equal(seen.groq.vaultName, 'GROQ_API_KEY');
  assert.equal(seen.groq.keyUrl, 'https://console.groq.com/keys');
  assert.equal(seen.groq.needs, undefined);
  assert.equal(seen.nvidia.needs, 'cors-free-transport');
  assert.equal(seen.zai.needs, 'cors-free-transport');
  assert.equal(seen.zaiCodingCn.needs, 'cors-free-transport');
  for (const description of seen.openCode)
    assert.ok(description.includes('Needs SLICC’s vault 1.12.2 or later.'));
  assert.equal(seen.added.store, 'vault');
  assert.equal(seen.added.vaultName, 'GROQ_API_KEY');
  assert.equal(seen.nvidiaAccount.needs, 'cors-free-transport');
  assert.equal(seen.groqReply, 'From api.groq.com.');
  assert.equal(seen.nvidiaReply, 'From integrate.api.nvidia.com.');
  const sent = (host) => seen.upstream.filter((entry) => new URL(entry.url).host === host);
  assert.ok(sent('api.groq.com').length > 0);
  assert.ok(
    sent('api.groq.com').every((entry) => entry.authorization === 'Bearer gsk-groq-key-0001')
  );
  assert.ok(
    sent('integrate.api.nvidia.com').every(
      (entry) => entry.authorization === 'Bearer nvapi-key-0001'
    )
  );
  for (const entry of sent('integrate.api.nvidia.com'))
    assert.deepEqual(entry.attribution, { 'x-billing-invoke-origin': 'SLICC' });
  for (const entry of sent('api.groq.com')) assert.deepEqual(entry.attribution, {});
  assert.deepEqual(
    seen.registered.filter((entry) => typeof entry === 'object' && entry.provider !== 'adobe'),
    []
  );
  assert.ok(seen.disconnected.includes('groq'));
  assert.ok(!seen.after.includes('groq'));
  assert.ok(seen.after.includes('nvidia'));
  assert.equal(seen.stillOffered, true);
});

test('a fields provider is added with its non-secret fields, refuses a bad one in connect, and sends its key to the URL they make', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const account = '0123456789abcdef0123456789abcdef';
  const seen = await page.evaluate(
    async ({ query, account }) => {
      const { owner, settings, agent, put, unput, log } = await window.openRegistry(query);
      await window.until(() => settings.providers().length > 0);
      const option = settings.providers().find((entry) => entry.id === 'cloudflare-workers-ai');
      const bedrock = settings.providers().find((entry) => entry.id === 'amazon-bedrock');
      const gateway = settings.providers().find((entry) => entry.id === 'cloudflare-ai-gateway');
      const azure = settings.providers().find((entry) => entry.id === 'azure');
      await put({
        kind: 'model',
        name: option.vaultName,
        provider: option.id,
        placeholder: 'fnox_proxy_cf',
        value: 'cf-token-key-0001',
      });
      const refused = await settings.connect(option.id, undefined, { account: 'nope' }).then(
        () => null,
        (error) => error.message
      );
      const empty = await settings.connect(option.id, undefined, {}).then(
        () => null,
        (error) => error.message
      );
      await window.until(() => settings.accounts().some((entry) => entry.id === option.id));
      const pending = {
        status: settings.accounts().find((entry) => entry.id === option.id)?.status,
        models: settings.models().filter((entry) => entry.id.startsWith(`${option.id}/`)).length,
      };
      const row = () => settings.accounts().find((entry) => entry.id === option.id);
      settings.disconnect(option.id);
      await new Promise((resolve) => setTimeout(resolve, 100));
      const kept = row()?.status;
      await unput(option.vaultName);
      await settings.remove(option.id);
      await window.until(() => !row());
      const cleaned = row() === undefined;
      await put({
        kind: 'model',
        name: option.vaultName,
        provider: option.id,
        placeholder: 'fnox_proxy_cf',
        value: 'cf-token-key-0001',
      });
      await settings.connect(option.id, undefined, { account });
      await window.until(
        () => settings.accounts().find((entry) => entry.id === option.id)?.status === 'connected'
      );
      const added = settings.accounts().find((entry) => entry.id === option.id);
      const reply = await window.reply(
        agent,
        'cloudflare-workers-ai/@cf/zai-org/glm-5.3',
        'Hello Cloudflare.'
      );
      const { upstream } = await log();
      const result = {
        option,
        bedrock,
        gateway,
        azure,
        refused,
        empty,
        pending,
        kept,
        cleaned,
        added,
        reply,
        upstream,
      };
      await owner.release();
      return result;
    },
    { query: QUERY, account }
  );
  assert.equal(seen.option.auth, 'fields');
  assert.equal(seen.option.needs, 'cors-free-transport');
  assert.equal(seen.option.vaultName, 'CLOUDFLARE_WORKERS_AI_API_KEY');
  assert.deepEqual(
    seen.option.fields.map((field) => [field.name, field.required]),
    [['account', true]]
  );
  assert.equal(seen.bedrock.auth, 'fields');
  assert.deepEqual(
    seen.bedrock.fields.map((field) => field.name),
    ['region']
  );
  assert.equal(seen.refused, 'A Cloudflare account ID is 32 characters of 0–9 and a–f.');
  assert.equal(seen.empty, 'Account ID can’t be empty.');
  assert.deepEqual(seen.pending, { status: 'disconnected', models: 0 });
  assert.equal(seen.kept, 'disconnected');
  assert.equal(seen.cleaned, true);
  assert.deepEqual(
    seen.added.fields.map((field) => [field.name, field.value, field.vaultSetting]),
    [['account', account, 'CLOUDFLARE_ACCOUNT_ID']]
  );
  assert.deepEqual(
    seen.option.fields.map((field) => field.vaultSetting),
    ['CLOUDFLARE_ACCOUNT_ID']
  );
  assert.deepEqual(
    seen.gateway.fields.map((field) => [field.name, field.vaultSetting]),
    [
      ['account', 'CLOUDFLARE_ACCOUNT_ID'],
      ['gateway', 'CLOUDFLARE_GATEWAY_ID'],
    ]
  );
  assert.deepEqual(
    seen.azure.fields.map((field) => [
      field.name,
      field.vaultSetting ?? null,
      field.customBase ?? null,
    ]),
    [
      ['endpoint', 'AZURE_OPENAI_RESOURCE_NAME', true],
      ['deployments', null, null],
    ]
  );
  assert.equal(seen.bedrock.fields[0].value, 'us-west-2');
  assert.ok(
    seen.bedrock.fields[0].options.some(
      (option) =>
        option.value === 'eu-central-1' && option.label === 'Europe (Frankfurt), eu-central-1'
    )
  );
  assert.equal(seen.reply, 'From api.cloudflare.com.');
  const sent = seen.upstream.filter((entry) => new URL(entry.url).host === 'api.cloudflare.com');
  assert.ok(sent.length > 0);
  for (const entry of sent) {
    assert.equal(
      new URL(entry.url).pathname,
      `/client/v4/accounts/${account}/ai/v1/chat/completions`
    );
    assert.equal(entry.authorization, 'Bearer cf-token-key-0001');
  }
});

test('a provider that refuses the SDK’s telemetry headers is offered as direct, and its requests go out without them', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const seen = await page.evaluate(async (query) => {
    const { owner, settings, agent, put, log } = await window.openRegistry(query);
    await window.until(() => settings.providers().length > 0);
    const option = settings.providers().find((entry) => entry.id === 'moonshotai');
    await put({
      kind: 'model',
      name: option.vaultName,
      provider: option.id,
      placeholder: 'fnox_proxy_moonshot',
      value: 'sk-moonshot-key-0001',
    });
    await settings.connect(option.id);
    await window.until(
      () => settings.accounts().find((entry) => entry.id === option.id)?.status === 'connected'
    );
    const reply = await window.reply(agent, 'moonshotai/kimi-k2.6', 'Hello Moonshot.');
    const { upstream } = await log();
    await owner.release();
    return { option, reply, upstream };
  }, QUERY);
  assert.equal(seen.option.needs, undefined);
  assert.equal(seen.reply, 'From api.moonshot.ai.');
  const sent = seen.upstream.filter((entry) => new URL(entry.url).host === 'api.moonshot.ai');
  assert.ok(sent.length > 0);
  for (const entry of sent) {
    assert.equal(entry.authorization, 'Bearer sk-moonshot-key-0001');
    assert.ok(entry.names.includes('content-type'));
    assert.deepEqual(
      entry.names.filter((name) => name.startsWith('x-stainless-')),
      []
    );
  }
});

test('a cors-free provider is shown but blocked without a CORS-free route, unblocks when one appears and blocks again, keeping its key', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const seen = await page.evaluate(async (query) => {
    const { owner, settings, agent, put, route } = await window.openRegistry(query);
    await window.until(() => settings.providers().length > 0);
    const option = () => settings.providers().find((entry) => entry.id === 'nvidia');
    const row = () => settings.accounts().find((entry) => entry.id === 'nvidia');
    const models = () => settings.models().filter((entry) => entry.id.startsWith('nvidia/')).length;
    const offered = option();
    await put({
      kind: 'model',
      name: offered.vaultName,
      provider: 'nvidia',
      placeholder: 'fnox_proxy_nvidia',
      value: 'nvapi-key-0001',
    });
    await settings.connect('nvidia');
    await window.until(() => row()?.status === 'connected');
    const before = {
      blocked: row().blocked,
      status: row().status,
      models: models(),
      groq: settings.providers().find((entry) => entry.id === 'groq').blocked ?? null,
    };
    await route({ crossOrigin: 'any' });
    await window.until(() => row() && !row().blocked && models() > 0);
    const opened = {
      blocked: row().blocked ?? null,
      option: option().blocked ?? null,
      models: models(),
    };
    const reply = await window.reply(
      agent,
      'nvidia/nvidia/nemotron-3-ultra-550b-a55b',
      'Hello NVIDIA.'
    );
    await route({ crossOrigin: 'cors' });
    await window.until(() => row()?.blocked === 'cors-free-transport');
    const closed = {
      blocked: row().blocked,
      status: row().status,
      models: models(),
      option: option().blocked,
    };
    await owner.release();
    return { offered, before, opened, reply, closed };
  }, 'registry&vault&route=cors');
  assert.equal(seen.offered.blocked, 'cors-free-transport');
  assert.equal(seen.offered.needs, 'cors-free-transport');
  assert.deepEqual(seen.before, {
    blocked: 'cors-free-transport',
    status: 'connected',
    models: 0,
    groq: null,
  });
  assert.equal(seen.opened.blocked, null);
  assert.equal(seen.opened.option, null);
  assert.ok(seen.opened.models > 0);
  assert.equal(seen.reply, 'From integrate.api.nvidia.com.');
  assert.deepEqual(seen.closed, {
    blocked: 'cors-free-transport',
    status: 'connected',
    models: 0,
    option: 'cors-free-transport',
  });
});

test('Xiaomi offers MiMo V2.6 Pro as its default, the model pi-coding-agent 1.4.0 picks', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const seen = await page.evaluate(async (query) => {
    const { owner, settings, put } = await window.openRegistry(query);
    await window.until(() => settings.providers().length > 0);
    const option = settings.providers().find((entry) => entry.id === 'xiaomi');
    await put({
      kind: 'model',
      name: option.vaultName,
      provider: option.id,
      placeholder: 'fnox_proxy_xiaomi',
      value: 'sk-xiaomi-key-0001',
    });
    await settings.connect(option.id);
    const xiaomi = () => settings.models().filter((entry) => entry.id.startsWith('xiaomi/'));
    await window.until(() => xiaomi().length > 0);
    const defaults = xiaomi()
      .filter((entry) => entry.default)
      .map((entry) => entry.id);
    const first = xiaomi()[0]?.id;
    await owner.release();
    return { defaults, first };
  }, QUERY);
  assert.deepEqual(seen.defaults, ['xiaomi/mimo-v2.6-pro']);
  assert.notEqual(seen.first, 'xiaomi/mimo-v2.6-pro');
});

test('OpenRouter and OpenCode requests are attributed to SLICC', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const seen = await page.evaluate(async (query) => {
    const { owner, settings, agent, put, log } = await window.openRegistry(query);
    await window.until(() => settings.providers().length > 0);
    const replies = {};
    for (const [id, modelId] of [
      ['openrouter', 'openrouter/moonshotai/kimi-k2.6'],
      ['opencode', 'opencode/kimi-k3.1-pro'],
    ]) {
      const option = settings.providers().find((entry) => entry.id === id);
      await put({
        kind: 'model',
        name: option.vaultName,
        provider: id,
        placeholder: `fnox_proxy_${id}`,
        value: `sk-${id}-key-0001`,
      });
      await settings.connect(id, undefined, undefined, { method: 'key' });
      await window.until(
        () => settings.accounts().find((entry) => entry.id === id)?.status === 'connected'
      );
      replies[id] = await window.reply(agent, modelId, `Hello ${id}.`);
    }
    const { upstream } = await log();
    await owner.release();
    return { replies, upstream };
  }, QUERY);
  assert.equal(seen.replies.openrouter, 'From openrouter.ai.');
  assert.equal(seen.replies.opencode, 'From opencode.ai.');
  const sent = (host) => seen.upstream.filter((entry) => new URL(entry.url).host === host);
  assert.ok(sent('openrouter.ai').length > 0);
  for (const entry of sent('openrouter.ai'))
    assert.deepEqual(entry.attribution, {
      'http-referer': 'https://www.sliccy.com',
      'x-openrouter-title': 'SLICC',
    });
  assert.ok(sent('opencode.ai').length > 0);
  for (const entry of sent('opencode.ai'))
    assert.deepEqual(entry.attribution, { 'x-opencode-client': 'SLICC' });
});

test('Settings offers every provider pi-ai ships, with Adobe and local, and a Gemini key from the vault answers a turn', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const seen = await page.evaluate(async (query) => {
    const { owner, settings, agent, put, log } = await window.openRegistry(query);
    await window.until(() => settings.providers().length > 0);
    const offered = settings.providers();
    const gemini = offered.find((option) => option.id === 'google');
    await put({
      kind: 'model',
      name: gemini.vaultName,
      provider: 'google',
      placeholder: 'fnox_proxy_gemini',
      value: 'gemini-key-0001',
    });
    await settings.connect('google');
    await window.until(
      () => settings.accounts().find((account) => account.id === 'google')?.status === 'connected'
    );
    const chosen = settings
      .models()
      .find((entry) => entry.id.startsWith('google/') && entry.default)?.id;
    const reply = await window.reply(agent, chosen, 'Hello Gemini.');
    const { upstream } = await log();
    const result = {
      ids: offered.map((option) => option.id),
      gemini: JSON.parse(
        JSON.stringify({
          name: gemini.name,
          auth: gemini.auth,
          keyUrl: gemini.keyUrl,
          vaultName: gemini.vaultName,
          needs: gemini.needs,
        })
      ),
      chosen,
      reply,
      sent: upstream
        .filter((entry) => new URL(entry.url).host === 'generativelanguage.googleapis.com')
        .map((entry) => entry.key),
    };
    await owner.release();
    return result;
  }, QUERY);
  const shipped = builtinProviders().map((provider) => provider.id);
  assert.deepEqual([...seen.ids].sort(), [...shipped, 'adobe', 'local'].sort());
  assert.deepEqual(seen.gemini, {
    name: 'Google',
    auth: 'api-key',
    keyUrl: 'https://aistudio.google.com/apikey',
    vaultName: 'GEMINI_API_KEY',
  });
  assert.equal(seen.chosen, 'google/gemini-3.1-pro-preview');
  assert.equal(seen.reply, 'From generativelanguage.googleapis.com.');
  assert.ok(seen.sent.length > 0);
  assert.ok(seen.sent.every((key) => key === 'gemini-key-0001'));
});

const EXPRESS_MODELS = ['gemini-3.1-pro-preview', 'gemini-3-flash-preview'];
const VERTEX_METHOD = {
  service: 'aiplatform.googleapis.com',
  method: 'google.cloud.aiplatform.v1.PredictionService.StreamGenerateContent',
};
const VERTEX_REFUSALS = {
  'AIzaSy-made-up-key-0001': {
    error: {
      code: 401,
      message:
        'API keys are not supported by this API. Expected OAuth2 access token or other authentication credentials that assert a principal. See https://cloud.google.com/docs/authentication',
      status: 'UNAUTHENTICATED',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'CREDENTIALS_MISSING',
          domain: 'googleapis.com',
          metadata: VERTEX_METHOD,
        },
      ],
    },
  },
  'AQ.made-up-key-0002': {
    error: {
      code: 401,
      message: 'API key not valid. Please pass a valid API key.',
      status: 'UNAUTHENTICATED',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'ACCESS_TOKEN_TYPE_UNSUPPORTED',
          metadata: VERTEX_METHOD,
        },
      ],
    },
  },
  'AQ.made-up-key-0003': {
    error: {
      code: 403,
      message: 'A made-up refusal: this key needs a project in the request.',
      status: 'PERMISSION_DENIED',
    },
  },
  'AQ.made-up-key-0004': {
    error: {
      code: 400,
      message: 'A made-up refusal: name a project in the request.',
      status: 'INVALID_ARGUMENT',
    },
  },
};

const vertexHelpers = () => {
  window.openVertex = async (query) => {
    const opened = await window.openRegistry(query);
    const { settings, agent, put } = opened;
    await window.until(() => settings.providers().length > 0);
    const offered = settings.providers().find((option) => option.id === 'google-vertex');
    const status = () =>
      settings.accounts().find((account) => account.id === 'google-vertex')?.status;
    let keys = 0;
    const connect = async (value) => {
      keys += 1;
      await put({
        kind: 'model',
        name: offered.vaultName,
        provider: 'google-vertex',
        placeholder: `fnox_proxy_vertex_${keys}`,
        value,
      });
      await settings.connect('google-vertex');
      await window.until(() => status() === 'connected');
      return status();
    };
    const chosen = () =>
      settings.models().find((entry) => entry.id.startsWith('google-vertex/') && entry.default)?.id;
    const refused = async () => {
      const model = chosen();
      agent.setModel(agent.active(), model);
      await window.until(
        () => agent.list().find((row) => row.id === agent.active())?.model === model
      );
      const before = agent.messages().length;
      await agent.send(agent.active(), 'Hello Vertex.');
      const error = () =>
        agent
          .messages()
          .slice(before)
          .flatMap((message) => message.parts ?? [])
          .find((part) => part.type === 'error');
      await window.until(error, 1000);
      return error();
    };
    return { ...opened, offered, status, connect, chosen, refused };
  };
};

test('Google Vertex AI connects with a Google Cloud API key alone, and a turn sends that key to Google’s global address', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.init(vertexHelpers);
  await page.goto('/');
  const seen = await page.evaluate(async (query) => {
    const { owner, agent, offered, connect, chosen, log } = await window.openVertex(query);
    const status = await connect('AQ.made-up-key-0000');
    const model = chosen();
    const reply = await window.reply(agent, model, 'Hello Vertex.');
    const { upstream } = await log();
    const result = {
      offered: JSON.parse(JSON.stringify(offered)),
      status,
      model,
      reply,
      sent: upstream
        .filter((entry) => new URL(entry.url).host.endsWith('aiplatform.googleapis.com'))
        .map(({ url, key }) => ({ url, key })),
    };
    await owner.release();
    return result;
  }, QUERY);
  assert.deepEqual(seen.offered, {
    id: 'google-vertex',
    name: 'Google Vertex AI',
    description:
      'Gemini on your Google Cloud bill, with a Google Cloud API key. Google may process requests in any region.',
    auth: 'api-key',
    vaultName: 'GOOGLE_CLOUD_API_KEY',
    keyUrl: 'https://console.cloud.google.com/agent-platform/studio/settings/api-keys',
  });
  assert.equal(seen.status, 'connected');
  const model = seen.model.replace('google-vertex/', '');
  assert.ok(EXPRESS_MODELS.includes(model), `${model} isn't listed for express keys`);
  assert.equal(seen.reply, 'From aiplatform.googleapis.com.');
  assert.ok(seen.sent.length > 0);
  for (const entry of seen.sent)
    assert.deepEqual(entry, {
      url: `https://aiplatform.googleapis.com/v1/publishers/google/models/${model}:streamGenerateContent?alt=sse`,
      key: 'AQ.made-up-key-0000',
    });
});

test('a Google Vertex AI key that Google refuses shows Google’s own reason, and a rejected key marks the account until it is replaced', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.init(vertexHelpers);
  await page.goto('/');
  const query = `${QUERY}&google-refuses=${encodeURIComponent(JSON.stringify(VERTEX_REFUSALS))}`;
  const seen = await page.evaluate(
    async (query, keys) => {
      const { owner, status, connect, refused } = await window.openVertex(query);
      const turns = [];
      for (const [key, code] of keys) {
        const before = await connect(key);
        const error = await refused();
        if (code === 401) await window.until(() => status() !== 'connected');
        turns.push({ before, error: JSON.parse(JSON.stringify(error ?? null)), after: status() });
      }
      await owner.release();
      return turns;
    },
    query,
    Object.entries(VERTEX_REFUSALS).map(([key, { error }]) => [key, error.code])
  );
  const [unbound, invalid, project, argument] = Object.values(VERTEX_REFUSALS).map(
    ({ error }) => error.message
  );
  const rejected = (detail) => ({
    type: 'error',
    message: 'Google Vertex AI rejected the API key.',
    detail,
    action: 'settings',
    account: 'google-vertex',
  });
  assert.deepEqual(seen, [
    { before: 'connected', error: rejected(unbound), after: 'expired' },
    { before: 'connected', error: rejected(invalid), after: 'expired' },
    { before: 'connected', error: rejected(project), after: 'connected' },
    {
      before: 'connected',
      error: { type: 'error', message: argument, action: 'retry' },
      after: 'connected',
    },
  ]);
});
