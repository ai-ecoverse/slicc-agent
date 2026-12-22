import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const helpers = () => {
  const dir = async (parts, create) => {
    let handle = await navigator.storage.getDirectory();
    for (const part of parts) handle = await handle.getDirectoryHandle(part, { create });
    return handle;
  };
  window.write = async (path, text) => {
    const parts = path.split('/').filter(Boolean);
    const name = parts.pop();
    const writable = await (
      await (await dir(parts, true)).getFileHandle(name, { create: true })
    ).createWritable();
    await writable.write(text);
    await writable.close();
  };
  window.read = async (path) => {
    const parts = path.split('/').filter(Boolean);
    const name = parts.pop();
    return (await (await (await dir(parts, false)).getFileHandle(name)).getFile()).text();
  };
};

test('memory: context files and memory reach the prompt, memory_write redacts secrets, and the memory panel port edits the files', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const seen = await staged(page, 'memory context files and memory', async () => {
    await window.write('/home/.pi/agent/AGENTS.md', 'Always answer in English.');
    await window.write(
      '/home/.pi/agent/memory/MEMORY.md',
      '## About the user\n\n### Name\ntag: user\n\nThe user is Sam.\n'
    );
    const { bootKernel } = await import('/kernel.js');
    await import('/dist-test/page.js');
    const kernel = await bootKernel();
    const params = new URLSearchParams([
      [
        'memory',
        JSON.stringify({
          section: 'Projects',
          title: 'harbor',
          body: 'Forecast API. Token sk-ant-api03-FAKEFAKEFAKEFAKEFAKEFAKE.',
          tag: 'project',
        }),
      ],
      ['answer', 'Saved.'],
    ]);
    const owner = await startTracked({
      worker: () => new Worker(`/dist-test/main-worker.js?${params}`, { type: 'module' }),
      kernel: { connect: () => kernel.connect() },
    });
    const connection = await owner.connect();
    const model = createAgentModel(connection, { storage: localStorage });
    const answer = await connection.prompt('Remember the harbor project.');
    const entries = connection.transcript.value.entries;
    const result = entries
      .filter((entry) => entry.kind === 'pi.tool-result')
      .map((entry) => entry.model[0].content.map((part) => part.text ?? '').join(''))[0];
    const until = (check, what = 'the state') => when([changed, every(100)], check, what);
    await until(() => model.memory.list().some((item) => item.title === 'harbor'));
    const listed = model.memory.list().map((item) => [item.title, item.tag]);
    const scopes = model.memory.scopes().map((scope) => scope.name);
    const coneFile = await window.read('/home/.pi/agent/memory/cone/MEMORY.md');
    model.memory.save({
      scope: model.memory.scopes().find((scope) => scope.name === 'global').id,
      section: 'Preferences',
      title: 'Short',
      body: 'Keep replies short.',
      tag: 'feedback',
    });
    await until(() => model.memory.list().some((item) => item.title === 'Short'));
    model.memory.remove(model.memory.list().find((item) => item.title === 'Name').id);
    await until(() => !connection.memories.value.some((item) => item.title === 'Name'));
    const globalFile = await window.read('/home/.pi/agent/memory/MEMORY.md');
    await owner.release();
    return {
      answer,
      result,
      listed,
      scopes,
      coneFile,
      globalFile,
      prompt: JSON.stringify(entries),
    };
  });
  assert.equal(seen.answer, 'Saved.');
  assert.match(
    seen.result,
    /^Saved "harbor" in Projects \(cone\/projects\/harbor\)\..*Redacted 1 thing that looked like a secret\.$/
  );
  assert.equal(
    seen.coneFile,
    '## Projects\n\n### harbor\ntag: project\n\nForecast API. Token [redacted].\n'
  );
  assert.deepEqual(seen.listed, [
    ['Name', 'user'],
    ['harbor', 'project'],
  ]);
  assert.deepEqual(seen.scopes.slice(0, 2), ['global', 'cone']);
  assert.equal(
    seen.globalFile,
    '## Preferences\n\n### Short\ntag: feedback\n\nKeep replies short.\n'
  );
  assert.match(seen.prompt, /Always answer in English\./);
  assert.match(seen.prompt, /The user is Sam\./);
});

const wrapped = 'q7Zk2mXv9RtB4nLw8YcD1sFh6GjP3aEu';

const bodies = [
  {
    title: 'Scheme alone',
    body: `Authorization: ApiKey\n${wrapped}\nRotated monthly.`,
    stored: 'Authorization: [redacted]\nRotated monthly.',
  },
  {
    title: 'Signature below',
    body: `Authorization: AWS4 Credential=x,\n Signature=${wrapped}\nRegion=us-east-1`,
    stored: 'Authorization: [redacted]\nRegion=us-east-1',
  },
  {
    title: 'Name without a value',
    body: `AWS_SECRET_ACCESS_KEY=\n${wrapped}\nAWS_REGION=us-east-1`,
    stored: 'AWS_SECRET_ACCESS_KEY=[redacted]\nAWS_REGION=us-east-1',
  },
  {
    title: 'Password before words',
    body: 'password:\nhunter22 for staging',
    stored: 'password: [redacted] for staging',
  },
  {
    title: 'Plain password alone',
    body: 'password:\ncorrecthorse\nRotated monthly.',
    stored: 'password: [redacted]\nRotated monthly.',
  },
  {
    title: 'Short header value below',
    body: 'Authorization:\nBasic dXNlcjpwYXNz\nRotated monthly.',
    stored: 'Authorization: [redacted]\nRotated monthly.',
  },
  {
    title: 'Header value before words',
    body: `Authorization:\n${wrapped} for staging\nRotated monthly.`,
    stored: 'Authorization: [redacted]\nRotated monthly.',
  },
  {
    title: 'Scheme and token',
    body: `Authorization: Bearer ${wrapped}\nRotated monthly.`,
    stored: 'Authorization: [redacted]\nRotated monthly.',
  },
  {
    title: 'Short Basic value before words',
    body: 'Authorization: Basic YTpi for staging',
    stored: 'Authorization: [redacted]',
  },
  {
    title: 'Header of several parts',
    body: `Authorization: Digest username="sam", realm="files", response="${wrapped}"`,
    stored: 'Authorization: [redacted]',
  },
  {
    title: 'Header in a command',
    body: 'curl -H "Authorization: Token correcthorse" https://files.example.com/',
    stored: 'curl -H "Authorization: [redacted]',
  },
  {
    title: 'Token inside a sentence',
    body: `Fix the authorization: only use ${wrapped} here, and only I change /etc/hosts.`,
    stored: 'Fix the authorization: only use [redacted] here, and only I change /etc/hosts.',
  },
  {
    title: 'Short secret inside a sentence',
    body: 'Fix the authorization: my secret is hunter22 ok, and only I change /etc/hosts.',
    stored: 'Fix the authorization: my secret is [redacted] ok, and only I change /etc/hosts.',
  },
  {
    title: 'Scheme and plain value before words',
    body: 'Authorization: Token correcthorse for staging',
    stored: 'Authorization: [redacted]',
  },
  {
    title: 'Small-letter scheme and short value before words',
    body: 'Authorization: basic YTpi for staging',
    stored: 'Authorization: [redacted]',
  },
  {
    title: 'Small-letter scheme and plain value before words',
    body: 'Authorization: token correcthorse for staging',
    stored: 'Authorization: [redacted]',
  },
  {
    title: 'Token below a sentence',
    body: `Fix the authorization: only use this one\n${wrapped}\nRotated monthly.`,
    stored: 'Fix the authorization: only use this one\n[redacted]\nRotated monthly.',
  },
  ...[
    'Fix the authorization:\nDo not touch /etc/fstab.',
    'password:\nnobody touches /etc',
    'Fix the authorization: only I change /etc/hosts.',
  ].map((body, index) => ({ title: `Prose ${index + 1}`, body, stored: body })),
];

const storedBodies = `## Notes\n\n${bodies
  .map(({ title, stored }) => `### ${title}\n\n${stored}\n`)
  .join('\n')}`;

test('memory: a manual save redacts a secret beside or below its name and keeps prose there whole', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const file = await staged(
    page,
    'saving named secrets',
    async (entries) => {
      const { bootKernel } = await import('/kernel.js');
      await import('/dist-test/page.js');
      const kernel = await bootKernel();
      const owner = await startTracked({
        worker: () => new Worker('/dist-test/main-worker.js', { type: 'module' }),
        kernel: { connect: () => kernel.connect() },
      });
      const connection = await owner.connect();
      const model = createAgentModel(connection, { storage: localStorage });
      const until = (check, what) => when([changed, every(100)], check, what);
      const cone = () => model.memory.scopes().find((scope) => scope.name === 'cone');
      await until(cone, 'the cone scope');
      for (const { title, body } of entries) {
        model.memory.save({ scope: cone().id, section: 'Notes', title, body, tag: null });
        await until(() => model.memory.list().some((item) => item.title === title), title);
      }
      const text = await window.read('/home/.pi/agent/memory/cone/MEMORY.md');
      await owner.release();
      return text;
    },
    bodies
  );
  assert.equal(file, storedBodies);
});

test('memory: an extraction redacts a secret beside or below its name and keeps prose there whole', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const file = await staged(
    page,
    'extracting named secrets',
    async (entries) => {
      await window.write(
        '/home/.pi/agent/settings.json',
        JSON.stringify({ memory: { idleMinutes: 0.03, extractModel: 'faux/faux-1' } })
      );
      const { bootKernel } = await import('/kernel.js');
      await import('/dist-test/page.js');
      const kernel = await bootKernel();
      const extracted = JSON.stringify(
        entries.map(({ title, body }) => ({ section: 'Notes', title, body }))
      );
      const params = new URLSearchParams([
        ['answer', 'Noted.'],
        ['answer', extracted],
      ]);
      const owner = await startTracked({
        worker: () => new Worker(`/dist-test/main-worker.js?${params}`, { type: 'module' }),
        kernel: { connect: () => kernel.connect() },
      });
      const connection = await owner.connect();
      const model = createAgentModel(connection, { storage: localStorage });
      await connection.prompt('Remember how we sign requests.');
      stage('the extracted memory');
      await when(
        [changed, every(100)],
        () =>
          entries.every(({ title }) => model.memory.list().some((item) => item.title === title)),
        'the extracted entries'
      );
      const text = await window.read('/home/.pi/agent/memory/cone/MEMORY.md');
      await owner.release();
      return text;
    },
    bodies
  );
  assert.equal(file, storedBodies);
});

test('memory: an open edit survives memory_write changing a different entry in the same file', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const seen = await staged(page, 'editing during memory_write', async () => {
    const file = '/home/.pi/agent/memory/cone/MEMORY.md';
    await window.write(
      file,
      '## Notes\n\n### Mine\n\nOriginal.\n\n### Neighbor\n\nFirst version.\n'
    );
    await import('/dist-test/page.js');
    await import('/node_modules/@ai-ecoverse/slicc-spectrum/dist/slicc-ui.js');
    const { bootKernel } = await import('/kernel.js');
    const kernel = await bootKernel();
    const params = new URLSearchParams([
      [
        'memory',
        JSON.stringify({ section: 'Notes', title: 'Neighbor', body: 'Written by the agent.' }),
      ],
      ['answer', 'Saved.'],
    ]);
    const owner = await startTracked({
      worker: () => new Worker(`/dist-test/main-worker.js?${params}`, { type: 'module' }),
      kernel: { connect: () => kernel.connect() },
    });
    const connection = await owner.connect();
    const model = createAgentModel(connection, { storage: localStorage });
    const row = (title) => model.memory.list().find((item) => item.title === title);
    const until = (check, what) => when([changed, every(50)], check, what);
    await until(() => row('Mine') && row('Neighbor'), 'both initial entries');
    const oldMine = row('Mine').id;
    const oldNeighbor = row('Neighbor').id;
    const ui = document.createElement('slicc-memory');
    ui.model = model;
    document.body.append(ui);
    const find = (selector) => ui.shadowRoot?.querySelector(selector);
    const mine = `[data-id="${oldMine}"]`;
    await until(() => find(`${mine} .head`), 'the memory panel');
    find(`${mine} .head`).click();
    await ui.updateComplete;
    find(`${mine} [data-action="edit"]`).click();
    await ui.updateComplete;
    find('[name="body"]').value = 'Unfinished owner edit.';
    await connection.prompt('Update the neighbor note.');
    await until(
      () => row('Neighbor')?.body === 'Written by the agent.',
      'the memory_write publication'
    );
    await ui.updateComplete;
    const draft = find('[name="body"]')?.value;
    const stable = row('Mine')?.id === oldMine;
    const changedNeighbor = row('Neighbor')?.id !== oldNeighbor;
    if (draft === 'Unfinished owner edit.' && stable) {
      find('.editor swc-button').click();
      await until(() => row('Mine')?.body === draft, 'the owner draft saved');
    }
    const text = await window.read(file);
    ui.remove();
    await owner.release();
    return { draft, stable, changedNeighbor, text };
  });
  assert.equal(seen.draft, 'Unfinished owner edit.');
  assert.ok(seen.stable);
  assert.ok(seen.changedNeighbor);
  assert.match(seen.text, /### Mine\n\nUnfinished owner edit\./);
  assert.match(seen.text, /### Neighbor\n\nWritten by the agent\./);
});

test('memory: a new cone gets its memory scope without a memory file changing', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const seen = await staged(page, 'memory a new cone gets', async () => {
    const { bootKernel } = await import('/kernel.js');
    await import('/dist-test/page.js');
    const kernel = await bootKernel();
    const owner = await startTracked({
      worker: () => new Worker('/dist-test/main-worker.js', { type: 'module' }),
      kernel: { connect: () => kernel.connect() },
    });
    const connection = await owner.connect();
    const scoped = (label) =>
      new Promise((resolve) => {
        let off = () => undefined;
        const look = () => {
          const scope = connection.memoryScopes.value?.find((item) => item.label === label);
          if (!scope) return;
          off();
          resolve(scope);
        };
        off = connection.memoryScopes.subscribe(look);
        look();
      });
    const first = await scoped('sliccy');
    const created = await connection.control.createCone('second', BACKGROUND_CONTEXT);
    const scope = await scoped('second');
    await owner.release();
    return { first, created: created.id, scope };
  });
  assert.equal(seen.first.name, 'cone');
  assert.equal(seen.scope.name, seen.created);
  assert.notEqual(seen.scope.id, seen.created);
});

const held = () => {
  window.heldMemory = async (files) => {
    for (const [path, text] of Object.entries(files)) await window.write(path, text);
    const { bootKernel } = await import('/kernel.js');
    await import('/dist-test/page.js');
    const kernel = await bootKernel(
      {},
      { worker: new URL('/held-memory-kernel-worker.js', location.href) }
    );
    let worker;
    const owner = await startTracked({
      worker: () => {
        worker = new Worker('/dist-test/main-worker.js', { type: 'module' });
        return worker;
      },
      kernel: { connect: () => kernel.connect() },
    });
    const connection = await owner.connect();
    const hold = new BroadcastChannel('held-memory');
    const heard = (check) =>
      new Promise((resolve) => {
        const look = ({ data }) => {
          if (!check(data)) return;
          hold.removeEventListener('message', look);
          resolve(data);
        };
        hold.addEventListener('message', look);
      });
    const scoped = (label) =>
      new Promise((resolve) => {
        let off = () => undefined;
        const look = () => {
          const scope = connection.memoryScopes.value?.find((item) => item.label === label);
          if (!scope) return;
          off();
          resolve(scope);
        };
        off = connection.memoryScopes.subscribe(look);
        look();
      });
    await scoped('sliccy');
    return {
      owner,
      connection,
      scoped,
      heard,
      arm: async () => {
        const armed = heard((data) => data === 'armed');
        hold.postMessage('arm');
        await armed;
        return { held: heard((data) => data === 'held') };
      },
      release: () => hold.postMessage('release'),
      reads: async () => {
        const counted = heard((data) => typeof data?.reads === 'number');
        hold.postMessage('count');
        return (await counted).reads;
      },
      close: () =>
        new Promise((resolve) => {
          const { port1, port2 } = new MessageChannel();
          port1.onmessage = ({ data }) => resolve(data);
          worker.postMessage({ close: port2 }, [port2]);
        }),
    };
  };
};

const files = {
  '/home/.pi/agent/memory/MEMORY.md': '## Notes\n\n### One\n\nShared note.\n',
  '/home/.pi/agent/memory/held/MEMORY.md': '## Notes\n\n### Two\n\nHeld note.\n',
  '/home/.pi/agent/agent-memory/reviewer/MEMORY.md': '## Notes\n\n### Three\n\nRole note.\n',
};

test('memory: a memory read that never settles does not keep a newer cone from its scope', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.init(held);
  await page.goto('/');
  await staged(
    page,
    'memory a memory read that',
    async (files) => {
      window.agent = await window.heldMemory(files);
    },
    files
  );
  await staged(page, 'memory a memory read that', async () => {
    window.holding = (await window.agent.arm()).held;
    await window.agent.connection.control.createCone('first', BACKGROUND_CONTEXT);
  });
  await page.evaluate(() => window.holding);
  const seen = await staged(page, 'memory a memory read that', async () => {
    const { agent } = window;
    const created = await agent.connection.control.createCone('second', BACKGROUND_CONTEXT);
    const scope = await agent.scoped('second');
    const first = await agent.scoped('first');
    agent.release();
    await agent.owner.release();
    return { created: created.id, scope, first: first.label };
  });
  assert.equal(seen.scope.name, seen.created);
  assert.equal(seen.first, 'first');
});

test('memory: after the agent host closes, no memory reload runs', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.init(held);
  await page.goto('/');
  await staged(
    page,
    'memory after the agent host',
    async (files) => {
      window.agent = await window.heldMemory(files);
    },
    files
  );
  await staged(page, 'memory after the agent host', async () => {
    window.holding = (await window.agent.arm()).held;
    await window.agent.connection.control.createCone('first', BACKGROUND_CONTEXT);
  });
  await page.evaluate(() => window.holding);
  assert.equal(await page.evaluate(() => window.agent.close()), 'closed');
  const later = await staged(page, 'memory after the agent host', async () => {
    const { agent } = window;
    const before = await agent.reads();
    agent.release();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const after = await agent.reads();
    await agent.owner.release();
    return after - before;
  });
  assert.equal(later, 0);
});

test('memory: a cone left idle has its turn extracted into its memory, also when the worker restarts while it waits', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const seen = await staged(page, 'the idle extraction', async () => {
    await window.write(
      '/home/.pi/agent/settings.json',
      JSON.stringify({ memory: { idleMinutes: 0.03, extractModel: 'faux/faux-1' } })
    );
    const { bootKernel } = await import('/kernel.js');
    await import('/dist-test/page.js');
    const kernel = await bootKernel();
    const extracted = JSON.stringify([
      { section: 'Preferences', title: 'Colour', body: 'The user likes teal.', tag: 'user' },
    ]);
    const params = new URLSearchParams([
      ['persist', '/.slicc/test-idle'],
      ['answer', extracted],
      ['answer', extracted],
    ]);
    const owner = await startTracked({
      worker: () => new Worker(`/dist-test/main-worker.js?${params}`, { type: 'module' }),
      kernel: { connect: () => kernel.connect() },
    });
    const first = await owner.connect();
    const answer = await first.prompt('I like teal.');
    stage('the restart');
    await owner.restart();
    const connection = await owner.connect();
    const model = createAgentModel(connection, { storage: localStorage });
    stage('the extracted memory');
    await when(
      [changed, every(100)],
      () => model.memory.list().some((item) => item.title.toLowerCase() === 'colour'),
      'the extracted entry'
    );
    const entry = model.memory.list().find((item) => item.title.toLowerCase() === 'colour');
    await owner.release();
    return { answer, body: entry.body, tag: entry.tag };
  });
  assert.match(seen.answer, /The user likes teal/);
  assert.equal(seen.body, 'The user likes teal.');
  assert.equal(seen.tag, 'user');
});

test('memory: a turn that ends while the idle watch sleeps is extracted one idle interval after that turn, also when a skipped lick follows it', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const seen = await staged(page, 'the turn during the idle sleep', async () => {
    const MINUTE = 60_000;
    await window.write(
      '/home/.pi/agent/settings.json',
      JSON.stringify({ memory: { idleMinutes: 30, extractModel: 'faux/faux-1' } })
    );
    await window.write(
      '/home/.slicc/webhooks/quiet.json',
      '{"message":"Quiet event","triage":"only releases"}'
    );
    const { bootKernel } = await import('/kernel.js');
    await import('/dist-test/page.js');
    const kernel = await bootKernel();
    const extracted = JSON.stringify([
      { section: 'Preferences', title: 'Colour', body: 'The user likes teal.', tag: 'user' },
    ]);
    const params = new URLSearchParams([
      ['triage', 'ignore'],
      ['answer', extracted],
      ['answer', extracted],
      ['answer', extracted],
    ]);
    const owner = await startTracked({
      worker: () => new Worker(`/dist-test/clock-main-worker.js?${params}`, { type: 'module' }),
      kernel: { connect: () => kernel.connect() },
    });
    const connection = await owner.connect();
    const model = createAgentModel(connection, { storage: localStorage });
    const off = model.monitor.on('snapshot', () => {});
    const watching = () =>
      connection.monitor.value?.tasks?.some(
        (row) => row.kind === 'slicc.memory-idle' && row.status === 'sleeping'
      );
    await when([connection.monitor, heard(model.monitor, 'snapshot')], watching, 'the idle sleep');
    const base = Date.now();
    const clock = new BroadcastChannel('slicc-test-clock');
    clock.postMessage({ now: base + 2 * MINUTE });
    stage('the turn');
    const answer = await connection.prompt('I like teal.');
    stage('the skipped lick');
    await when(
      [files(kernel, ['/var/lib/slicc/agent/requests'])],
      async () =>
        (await kernel.run(['bash', '-c', 'test -d /var/lib/slicc/agent/requests/in'])).status === 0,
      'the control directory'
    );
    const sent = await kernel.run([
      'bash',
      '-c',
      'agent send cone --lick=webhook --source quiet "a push to a branch"',
    ]);
    await when(
      [connection.transcript, every(100)],
      () => (connection.transcript.value?.entries ?? []).at(-1)?.kind === 'slicc.lick-triage',
      'the triage entry'
    );
    const listed = () => model.memory.list().some((item) => item.title.toLowerCase() === 'colour');
    const early = listed();
    clock.postMessage({ now: base + 32 * MINUTE + 10_000 });
    stage('the extracted memory');
    await when([changed, every(100)], listed, 'the extracted entry');
    off();
    await owner.release();
    return { answer, sent: sent.status, early };
  });
  assert.match(seen.answer, /The user likes teal/);
  assert.equal(seen.sent, 0);
  assert.equal(seen.early, false);
});

test('memory: a memory idle watch an earlier slicc-agent left sleeping resumes under this one, extracts the turn and gets no second watch', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const fixture = readFileSync(
    new URL('./fixtures/memory-idle-session.sqlite.gz', import.meta.url)
  ).toString('base64');
  const seen = await staged(
    page,
    'the stored idle watch',
    async (bytes64) => {
      const directory = '/.slicc/legacy-idle';
      await window.write(
        '/home/.pi/agent/settings.json',
        JSON.stringify({ memory: { idleMinutes: 30, extractModel: 'faux/faux-1' } })
      );
      const { bootKernel } = await import('/kernel.js');
      await import('/dist-test/page.js');
      stage('import the fixture');
      const imported = await new Promise((resolve) => {
        const worker = new Worker(
          `/dist-test/upgrade-worker.js?mode=import&directory=${directory}`,
          { type: 'module' }
        );
        worker.onmessage = ({ data }) => {
          worker.terminate();
          resolve(data);
        };
        worker.postMessage({ fixture: Uint8Array.from(atob(bytes64), (c) => c.charCodeAt(0)) });
      });
      if (imported.error) return imported;
      const kernel = await bootKernel();
      const extracted = JSON.stringify([
        { section: 'Preferences', title: 'Colour', body: 'The user likes teal.', tag: 'user' },
      ]);
      const params = new URLSearchParams([
        ['persist', directory],
        ['answer', extracted],
        ['answer', extracted],
        ['answer', extracted],
      ]);
      const owner = await startTracked({
        worker: () => new Worker(`/dist-test/clock-main-worker.js?${params}`, { type: 'module' }),
        kernel: { connect: () => kernel.connect() },
      });
      const connection = await owner.connect();
      const model = createAgentModel(connection, { storage: localStorage });
      const off = model.monitor.on('snapshot', () => {});
      const sources = [connection.monitor, heard(model.monitor, 'snapshot')];
      const asleep = (after) =>
        when(
          sources,
          () => {
            const rows = (connection.monitor.value?.tasks ?? []).filter(
              (row) => row.kind === 'slicc.memory-idle'
            );
            return rows.length &&
              rows.every((row) => row.status === 'sleeping' && row.until > after)
              ? rows
              : undefined;
          },
          `the idle watch asleep past ${after}`
        );
      const stored = await asleep(0);
      stage('the extracted memory');
      new BroadcastChannel('slicc-test-clock').postMessage({ now: Date.now() + 31 * 60_000 });
      await when(
        [changed, every(100)],
        () => model.memory.list().some((item) => item.title.toLowerCase() === 'colour'),
        'the extracted entry'
      );
      const watches = await asleep(Date.now() + 31 * 60_000);
      const entry = model.memory.list().find((item) => item.title.toLowerCase() === 'colour');
      off();
      await owner.release();
      return {
        stored: stored.map((row) => [row.id, row.agentId]),
        watches: watches.map((row) => [row.id, row.agentId]),
        body: entry.body,
      };
    },
    fixture
  );
  assert.equal(seen.error, undefined, seen.error);
  assert.deepEqual(seen.stored, [['17', 'cone']]);
  assert.deepEqual(seen.watches, [['17', 'cone']]);
  assert.equal(seen.body, 'The user likes teal.');
});
