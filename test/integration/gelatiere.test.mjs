import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const fixture = await readFile('test/integration/fixtures/gelatiere/suggestions.json', 'utf8');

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

test('the suggestions sprinkle shows the gelatiere store, a dismiss stays in the store, and a try reaches the cone', async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const seen = await staged(
    page,
    'the suggestions sprinkle shows the',
    async (stored) => {
      await window.write('/home/.gelatiere/suggestions.json', stored);
      const { bootKernel } = await import('/kernel.js');
      await import('/dist-test/page.js');
      const kernel = await bootKernel();
      const answers = Array.from({ length: 4 }, () => 'answer=Noted.').join('&');
      const owner = await startTracked({
        worker: () => new Worker(`/dist-test/main-worker.js?${answers}`, { type: 'module' }),
        kernel: { connect: () => kernel.connect() },
      });
      const connection = await owner.connect();
      const model = createAgentModel(connection, { storage: localStorage });
      await model.agent.ready();
      const until = (check, what = 'the state') => when([changed, every(100)], check, what);
      await until(() => model.sprinkles.list().some((item) => item.id === 'suggestions'));
      const listed = model.sprinkles
        .list()
        .map((item) => [item.id, item.title, item.icon, Boolean(item.inline)]);
      const card = await model.sprinkles.call('suggestions', 'readFile', [
        '/shared/.gelatiere/suggestions.json',
      ]);
      model.sprinkles.send('suggestions', { action: 'gelatiere-dismiss', data: { id: 'tip-utc' } });
      await until(
        async () =>
          JSON.parse(await window.read('/home/.gelatiere/suggestions.json')).find(
            (item) => item.id === 'tip-utc'
          ).dismissedAt
      );
      model.sprinkles.send('suggestions', {
        action: 'gelatiere-try',
        data: { id: 'use-case-release-notes', prompt: 'ignored', title: 'Draft notes' },
      });
      const licks = () => model.agent.messages().filter((message) => message.role === 'lick');
      await until(() => licks().length > 0);
      const store = JSON.parse(await window.read('/home/.gelatiere/suggestions.json'));
      await owner.release();
      return {
        listed,
        card: JSON.parse(card).length,
        licks: licks().map((lick) => [lick.channel, lick.text]),
        dismissed: Boolean(store.find((item) => item.id === 'tip-utc').dismissedAt),
        taken: Boolean(store.find((item) => item.id === 'use-case-release-notes').takenAt),
      };
    },
    fixture
  );
  assert.deepEqual(seen.listed, [
    ['suggestions', 'Suggestions', seen.listed[0][2], false],
    ['welcome', 'Welcome', 'sparkles', true],
  ]);
  assert.equal(seen.card, 7);
  assert.deepEqual(seen.licks, [['sprinkle', 'gelatiere-try']]);
  assert.equal(seen.dismissed, true);
  assert.equal(seen.taken, true);
});

test('the welcome profile ranks a fake www.sliccy.com catalog through the production worker, and the catalog is cached', async (t) => {
  const rows = [
    {
      name: 'github',
      displayName: 'GitHub',
      description: 'Work with GitHub',
      repo: 'ai-ecoverse/skills',
      path: 'skills/',
      skill: 'github',
      installAll: '',
      apps: 'github',
      tasks: 'build-websites',
      role: 'developer',
      purpose: 'work',
      boost: '',
    },
    {
      name: 'linkedin',
      displayName: 'LinkedIn',
      description: 'Post to LinkedIn',
      repo: 'ai-ecoverse/skills',
      path: '',
      skill: 'linkedin',
      installAll: '',
      apps: 'linkedin',
      tasks: 'write-content',
      role: 'marketer',
      purpose: 'school',
      boost: '',
    },
  ];
  const acme = [
    {
      name: 'acme-tools',
      displayName: 'Acme tools',
      description: 'Internal tools',
      repo: 'acme/skills',
      path: 'tools/',
      skill: '',
      installAll: 'true',
      apps: 'github',
      tasks: '',
      role: '',
      purpose: '',
      boost: '2',
    },
  ];
  const page = await chrome.page(t);
  chrome.overrides.set('/fake-catalog/catalog.json', JSON.stringify({ total: 2, data: rows }));
  chrome.overrides.set('/fake-catalog/acme-inc.json', JSON.stringify({ total: 1, data: acme }));
  await page.init(helpers);
  await page.goto('/');
  const seen = await staged(page, 'the welcome profile ranks a', async () => {
    const { bootKernel } = await import('/kernel.js');
    await import('/dist-test/page.js');
    const kernel = await bootKernel();
    const params = new URLSearchParams([
      ['catalog', '/fake-catalog/'],
      [
        'tool',
        JSON.stringify({
          name: 'bash',
          args: { command: 'gelatiere catalog --json > /home/catalog-out.json' },
        }),
      ],
      ['answer', 'Welcome!'],
    ]);
    const owner = await startTracked({
      worker: () => new Worker(`/dist-test/main-worker.js?${params}`, { type: 'module' }),
      kernel: { connect: () => kernel.connect() },
    });
    const connection = await owner.connect();
    const model = createAgentModel(connection, { storage: localStorage });
    await model.agent.ready();
    const until = (check, what = 'the state') =>
      when([changed, every(100)], () => check().catch(() => undefined), what);
    await until(async () => model.sprinkles.list().some((item) => item.id === 'welcome'));
    const profile = {
      purpose: 'work',
      role: 'developer',
      tasks: ['build-websites'],
      name: 'Sam',
      company: 'Acme Inc.',
      apps: ['github'],
    };
    model.sprinkles.send('welcome', { action: 'onboarding-complete', data: profile });
    const out = await until(async () => JSON.parse(await window.read('/home/catalog-out.json')));
    const saved = JSON.parse(await window.read('/home/.welcome.json'));
    const cached = JSON.parse(await window.read('/home/.gelatiere/catalog/catalog.json'));
    const missing = JSON.parse(await window.read('/home/.gelatiere/catalog/use-cases.json'));
    await owner.release();
    return { out, saved, cached: cached.rows.length, missing: missing.rows.length };
  });
  assert.deepEqual(seen.saved.company, 'Acme Inc.');
  assert.equal(seen.out.profile, true);
  assert.deepEqual(
    seen.out.sources.map((line) => line.split(' (')[0]),
    ['skills: fresh', 'company acme-inc: fresh', 'use cases: missing']
  );
  assert.deepEqual(
    seen.out.candidates.map((item) => [item.id, item.score]),
    [
      ['catalog-github', 7],
      ['catalog-acme-tools', 6],
    ]
  );
  assert.deepEqual(seen.out.candidates[1], {
    id: 'catalog-acme-tools',
    kind: 'skill',
    title: 'Acme tools',
    body: 'Internal tools',
    evidence: 'www.sliccy.com catalog: apps(github)',
    score: 6,
    repo: 'acme/skills',
    path: 'tools/',
    all: true,
  });
  assert.equal(seen.cached, 2);
  assert.equal(seen.missing, 0);
  assert.ok(chrome.requests.includes('/fake-catalog/use-cases.json'));
});

const usersBoot = () => {
  window.boot = async (query, blocked) => {
    window.blocked = blocked;
    const { bootKernel } = await import('/kernel.js');
    await import('/dist-test/page.js');
    const kernel = await bootKernel({}, { users: 'enforce' });
    window.sh = (command, user) =>
      kernel.run(
        ['bash', '-c', command],
        user ? { user, tag: JSON.stringify({ kind: 'user', where: 'terminal:1' }) } : {}
      );
    window.owner = await startTracked({
      worker: () => {
        window.worker = new Worker(`/dist-test/main-worker.js?${query}`, { type: 'module' });
        return window.worker;
      },
      kernel: {
        connect: (options) =>
          options?.user?.startsWith(window.blocked)
            ? Promise.reject(Object.assign(new Error('refused'), { code: 'EIO' }))
            : kernel.connect(options?.user ? { user: options.user } : undefined),
        users: kernel.users,
      },
    });
    await createAgentModel(await window.owner.connect(), { storage: localStorage }).agent.ready();
  };
};

const STORE = '/var/lib/slicc/agent/shared/.gelatiere/suggestions.json';
const UPSKILL = `#!/bin/bash
id -un >> /tmp/upskill-ran
mkdir -p "$HOME/.pi/agent/skills/picked"
printf -- '---\\nname: picked\\ndescription: Picked\\n---\\n' > "$HOME/.pi/agent/skills/picked/SKILL.md"
`;
const PICKED = [
  {
    id: 'picked',
    kind: 'skill',
    title: 'Picked',
    body: 'Picked',
    skill: 'picked',
    repo: 'example/skills',
  },
];

test('gelatiere fails closed when the agent environment cannot be resolved', async (t) => {
  const page = await chrome.page(t);
  await page.init(usersBoot);
  await page.goto('/');
  await staged(
    page,
    'gelatiere fails closed',
    (query, blocked) => window.boot(query, blocked),
    'answer=Done.',
    'scoop-'
  );
  await page.within(
    60000,
    async () => (await window.sh('test -d /var/lib/slicc/agent/requests/cone/in')).status === 0
  );
  const spawned = await page.evaluate(() =>
    window.sh('agent --async --name helper --prompt "Help"', 'cone')
  );
  assert.equal(spawned.status, 0, spawned.stderr);
  const user = `scoop-${spawned.stdout.trim()}`;
  await page.within(
    60000,
    async (user) =>
      (await window.sh(`test -d /var/lib/slicc/agent/requests/${user}/in`)).status === 0,
    user
  );
  const seen = await staged(
    page,
    'gelatiere fails closed',
    async (user, store, upskill, picked) => {
      const put = (path, text) =>
        window.sh(`cat > ${path} <<'EOF'\n${text}\nEOF\nchmod 755 ${path}`);
      await window.sh(`mkdir -p ${store.slice(0, store.lastIndexOf('/'))}`);
      await put(store, picked);
      await put('/usr/local/bin/upskill', upskill);
      await window.sh(`echo '[]' > /tmp/mine.json && chmod 644 /tmp/mine.json`);
      const asked = [];
      for (const command of [
        'gelatiere install picked',
        'gelatiere suggest /tmp/mine.json',
        'gelatiere catalog',
      ])
        asked.push(await window.sh(command, user));
      const before = await window.sh('cat /tmp/upskill-ran');
      const host = await window.sh('gelatiere install picked');
      const { port1, port2 } = new MessageChannel();
      const logged = new Promise((resolve) => {
        port1.onmessage = ({ data }) => resolve(data);
      });
      window.worker.postMessage({ logged: port2 }, [port2]);
      window.blocked = undefined;
      const requests = '/var/lib/slicc/agent/requests';
      await when(
        [every(200)],
        async () => (await window.sh(`test -e ${requests}/${user}.down`)).status !== 0,
        'the connection'
      );
      const again = await window.sh('gelatiere suggest /tmp/mine.json', user);
      const told = (await logged).filter((line) => line.includes(`the commands of ${user}`));
      return {
        asked: asked.map(({ status, stdout, stderr }) => ({ status, text: stdout + stderr })),
        before: before.stdout,
        told,
        again: again.stdout + again.stderr,
        host: { status: host.status, text: host.stdout + host.stderr },
      };
    },
    user,
    STORE,
    UPSKILL,
    JSON.stringify(PICKED)
  );
  for (const answer of seen.asked)
    assert.deepEqual(answer, {
      status: 1,
      text: `gelatiere: SLICC can't work as ${user} right now, so nothing ran. It keeps trying.\n`,
    });
  assert.equal(seen.before, '');
  assert.doesNotMatch(seen.again, /right now|isn't running/);
  assert.equal(seen.told.length, 1);
  assert.match(seen.told[0], /the commands of scoop-\S+ don't work: .*refused/);
  assert.equal(seen.host.status, 0, seen.host.text);
});
