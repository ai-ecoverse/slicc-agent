import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';
import corpus from './fixtures/frontmatter.json' with { type: 'json' };

const chrome = await launch();
after(() => chrome.close());

const LINKEDIN = `---
name: linkedin
description: Manage a LinkedIn company page — publish posts with consistent brand
  voice, grow engagement, respond to comments, analyze performance, preview profiles,
  and aggregate engagement for the monday dispatcher. Maintains a knowledge base of
  content ideas, audience insights, and brand guidelines. Use when the user wants to
  publish a LinkedIn post, draft LinkedIn content, check LinkedIn comments, respond
  to engagement, plan content strategy, review brand voice, view a LinkedIn profile,
  or manage a company page. Activate on mentions of LinkedIn, LinkedIn post, company
  page, social media, content calendar, engagement, brand voice, or audience growth.
allowed-tools: bash
---
Manage the company page.`;
const DESCRIPTION = LINKEDIN.split('description: ')[1]
  .split('\nallowed-tools:')[0]
  .split('\n')
  .map((line) => line.trim())
  .join(' ');

test('boot lists the full bundled LinkedIn description without warn licks', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const seen = await staged(
    page,
    'the LinkedIn skill on boot',
    async (skill) => {
      let dir = await navigator.storage.getDirectory();
      for (const part of ['usr', 'share', 'skills', 'linkedin'])
        dir = await dir.getDirectoryHandle(part, { create: true });
      const writable = await (
        await dir.getFileHandle('SKILL.md', { create: true })
      ).createWritable();
      await writable.write(skill);
      await writable.close();
      await import('/dist-test/page.js');
      const { bootKernel } = await import('/kernel.js');
      const kernel = await bootKernel();
      const owner = await startTracked({
        worker: () => new Worker('/dist-test/main-worker.js?answer=Done.', { type: 'module' }),
        kernel: { connect: () => kernel.connect() },
      });
      const connection = await owner.connect();
      const agent = createAgentModel(connection, { storage: localStorage }).agent;
      await agent.ready();
      await when(
        [connection.commands],
        () => connection.commands.value.some((command) => command.name === 'skill:linkedin'),
        'the LinkedIn skill'
      );
      const result = {
        skill: connection.commands.value.find((command) => command.name === 'skill:linkedin'),
        warnings: agent
          .messages()
          .filter((message) => message.role === 'lick' && message.severity === 'warn'),
      };
      await owner.release();
      return result;
    },
    LINKEDIN
  );
  assert.equal(seen.skill.description, DESCRIPTION);
  assert.deepEqual(seen.warnings, []);
});

test('bundled skills keep their pinned text and write no fixed /tmp file, and the corpus keeps its old descriptions', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const fixtures = corpus.filter((row) => !row.file.startsWith('packages/'));
  const bundled = corpus.filter((row) => row.file.startsWith('packages/vfs-root/skills/'));
  const seen = await staged(
    page,
    'the frontmatter compatibility corpus',
    async (fixtures, names) => {
      for (const fixture of fixtures) {
        let dir = await navigator.storage.getDirectory();
        for (const part of ['usr', 'share', 'skills', fixture.expected.fields.name])
          dir = await dir.getDirectoryHandle(part, { create: true });
        const writable = await (
          await dir.getFileHandle('SKILL.md', { create: true })
        ).createWritable();
        await writable.write(fixture.text);
        await writable.close();
      }
      await import('/dist-test/page.js');
      const { bootKernel } = await import('/kernel.js');
      const kernel = await bootKernel();
      const owner = await startTracked({
        worker: () => new Worker('/dist-test/main-worker.js?answer=Done.', { type: 'module' }),
        kernel: { connect: () => kernel.connect() },
      });
      const connection = await owner.connect();
      const agent = createAgentModel(connection, { storage: localStorage }).agent;
      await agent.ready();
      await when(
        [connection.commands],
        () => connection.commands.value.some((command) => command.name === 'skill:deploy-notes'),
        'the profile fixture skill'
      );
      await when(
        [files(kernel, ['/usr/local/bin'])],
        async () => (await kernel.run(['bash', '-c', 'test -x /usr/local/bin/agent'])).status === 0,
        'the agent command'
      );
      const roles = await kernel.run(['bash', '-c', 'agent list --agents']);
      const installed = {};
      for (const name of names)
        installed[name] = (
          await kernel.run(['cat', `/var/lib/slicc/agent/skills/${name}/SKILL.md`])
        ).stdout;
      const result = {
        commands: connection.commands.value,
        installed,
        roles,
        warnings: agent
          .messages()
          .filter((message) => message.role === 'lick' && message.severity === 'warn'),
      };
      await owner.release();
      return result;
    },
    fixtures,
    bundled.map((row) => row.file.split('/').at(-2))
  );
  for (const row of bundled) {
    const text = seen.installed[row.file.split('/').at(-2)];
    assert.equal(text, row.text, row.file);
    assert.doesNotMatch(text, /(?:>|-o|--output|--filename|tee) ?\/tmp\//, row.file);
  }
  assert.equal(seen.roles.status, 0);
  assert.doesNotMatch(seen.roles.stdout, /warning:/);
  for (const row of corpus) {
    const { fields } = row.expected;
    if (row.file.includes('/agents/')) {
      assert.ok(
        seen.roles.stdout.includes(`${fields.name}\tbuiltin\t${fields.description}`),
        row.file
      );
    } else {
      const name = row.file.includes('/prompts/')
        ? row.file.split('/').at(-1).replace(/\.md$/, '')
        : `skill:${fields.name}`;
      assert.equal(
        seen.commands.find((command) => command.name === name)?.description,
        fields.description,
        row.file
      );
    }
  }
  assert.deepEqual(seen.warnings, []);
});

test('boot salvages a skill with a stray line and preserves another full description', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const seen = await staged(
    page,
    'skills with one stray frontmatter line',
    async (skills) => {
      for (const [name, skill] of Object.entries(skills)) {
        let dir = await navigator.storage.getDirectory();
        for (const part of ['usr', 'share', 'skills', name])
          dir = await dir.getDirectoryHandle(part, { create: true });
        const writable = await (
          await dir.getFileHandle('SKILL.md', { create: true })
        ).createWritable();
        await writable.write(skill);
        await writable.close();
      }
      await import('/dist-test/page.js');
      const { bootKernel } = await import('/kernel.js');
      const kernel = await bootKernel();
      const owner = await startTracked({
        worker: () => new Worker('/dist-test/main-worker.js?answer=Done.', { type: 'module' }),
        kernel: { connect: () => kernel.connect() },
      });
      const connection = await owner.connect();
      const agent = createAgentModel(connection, { storage: localStorage }).agent;
      await agent.ready();
      await when(
        [connection.commands],
        () => connection.commands.value.some((command) => command.name === 'skill:linkedin'),
        'the unaffected skill'
      );
      const warnings = () =>
        agent
          .messages()
          .filter((message) => message.role === 'lick' && message.severity === 'warn');
      await when([every(100)], () => warnings().length > 0, 'the warning about the stray line');
      const result = { commands: connection.commands.value, warnings: warnings() };
      await owner.release();
      return result;
    },
    {
      'stray-note':
        '---\nname: stray-note\ndescription: does x\nThis is a note\nlicense: MIT\n---\nUseful instructions.',
      linkedin: LINKEDIN,
    }
  );
  assert.equal(
    seen.commands.find((command) => command.name === 'skill:stray-note')?.description,
    'does x'
  );
  assert.equal(
    seen.commands.find((command) => command.name === 'skill:linkedin')?.description,
    DESCRIPTION
  );
  assert.equal(seen.warnings.length, 1);
  assert.match(JSON.stringify(seen.warnings[0]), /stray-note/);
  assert.match(JSON.stringify(seen.warnings[0]), /at line 4/);
});

test("a skill whose disable-model-invocation is indented isn't offered to the model, a message says why, and /skill:name still inserts it", async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const seen = await staged(
    page,
    'a skill with an indented setting',
    async (skills) => {
      await import('/dist-test/page.js');
      const { bootKernel } = await import('/kernel.js');
      const kernel = await bootKernel();
      const { attachKernel } = await import(
        '/node_modules/@ai-ecoverse/slicc-kernel/dist/index.js'
      );
      const terminal = await attachKernel(await kernel.connect());
      for (const [name, text] of Object.entries(skills)) {
        await terminal.fs.mkdir(`/home/.pi/agent/skills/${name}`, { recursive: true });
        await terminal.fs.writeFile(`/home/.pi/agent/skills/${name}/SKILL.md`, text);
      }
      let worker;
      const owner = await startTracked({
        worker: () => {
          worker = new Worker(
            '/dist-test/main-worker.js?answer=Noted.&answer=Done.&answer=Done.&answer=Done.',
            { type: 'module' }
          );
          return worker;
        },
        kernel: { connect: () => kernel.connect() },
      });
      const connection = await owner.connect();
      const agent = createAgentModel(connection, { storage: localStorage }).agent;
      await agent.ready();
      await when(
        [connection.commands],
        () => connection.commands.value.some(({ name }) => name === 'skill:release'),
        'the skill'
      );
      await agent.send(agent.active(), '/skill:release now');
      const requests = () =>
        new Promise((resolve) => {
          const channel = new MessageChannel();
          channel.port1.onmessage = ({ data }) => resolve(data);
          worker.postMessage({ requests: channel.port2 }, [channel.port2]);
        });
      const sent = await when(
        [every(100)],
        async () => {
          const all = (await requests()).join('\n');
          return all.includes('Only when asked.') && all;
        },
        'the inserted skill'
      );
      const licks = agent
        .messages()
        .filter((message) => message.role === 'lick' && message.severity === 'warn');
      const commands = connection.commands.value;
      await owner.release();
      return { sent, licks: JSON.stringify(licks), commands };
    },
    {
      release:
        '---\nname: release\ndescription: Releases it: the package\n  disable-model-invocation: true\n---\nOnly when asked.',
      notes: '---\nname: notes\ndescription: Writes notes\n---\nWrite.',
    }
  );
  assert.equal(
    seen.commands.find(({ name }) => name === 'skill:release')?.description,
    'Releases it: the package'
  );
  assert.match(seen.sent, /<skill name=\\"notes\\"/);
  assert.doesNotMatch(seen.sent, /<skill name=\\"release\\" location=\\"[^>]*>Releases it/);
  assert.match(seen.licks, /disable-model-invocation.{1,4} is indented under another line/);
  assert.doesNotMatch(seen.licks, /notes/);
});

const yaml = (reason) => `its frontmatter can't be read: ${reason}`;
const LIST = "its list of tools can't be read";
const other = (key) =>
  `SLICC doesn't read "${key}"; write a "tools:" list of what the role may use, such as tools: read, bash`;
const LEFT_OUT = {
  'tagged-item': ['tools:\n  - read\n  - !x grep', yaml('Unresolved tag: !x at line 6, column 5')],
  'explicit-key': [
    '? tools: [read, grep]',
    yaml('With stringKeys, all keys must be strings at line 4, column 8'),
  ],
  compact: [
    'tools:[read, grep]\nlicense: MIT',
    yaml('Implicit keys need to be on a single line at line 4, column 1'),
  ],
  'tagged-flow': ['tools: [read, mcp__*, !x]', yaml('Unresolved tag: !x at line 4, column 23')],
  mapping: ['tools:\n  write: false\n  bash: false', LIST],
  indented: ['  tools: [read]', 'its "tools:" line is indented under another one'],
  upper: ['Tools: read', other('Tools')],
  single: ['tool: read', other('tool')],
  denied: ['disallowedTools: Write, Bash', other('disallowedTools')],
  scout: ['tools:\n  read: true', LIST],
};

test("a role whose tools can't be read is left out, starting it says why and starts no scoop, while one beside it runs with exactly the tools it lists", async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const roleOf = (name, tools) =>
    `---\nname: ${name}\ndescription: read only\n${tools}\n---\nYou only read.`;
  const roles = Object.entries({ ...LEFT_OUT, sound: ['tools: [read]'] }).map(([name, [tools]]) => [
    name,
    roleOf(name, tools),
  ]);
  const seen = await staged(
    page,
    'roles with unreadable tools',
    async (roles) => {
      await import('/dist-test/page.js');
      const { bootKernel } = await import('/kernel.js');
      const kernel = await bootKernel();
      const { attachKernel } = await import(
        '/node_modules/@ai-ecoverse/slicc-kernel/dist/index.js'
      );
      const terminal = await attachKernel(await kernel.connect());
      await terminal.fs.mkdir('/home/.pi/agent/agents', { recursive: true });
      for (const [name, text] of roles)
        await terminal.fs.writeFile(`/home/.pi/agent/agents/${name}.md`, text);
      const params = new URLSearchParams(roles.map(() => ['answer', 'Ran.']));
      let worker;
      const owner = await startTracked({
        worker: () => {
          worker = new Worker(`/dist-test/main-worker.js?${params}`, { type: 'module' });
          return worker;
        },
        kernel: { connect: () => kernel.connect() },
      });
      await owner.connect();
      await when(
        [files(kernel, ['/usr/local/bin'])],
        () => terminal.fs.exists('/usr/local/bin/agent'),
        'the agent command'
      );
      const sh = (command) => kernel.run(['bash', '-c', command]);
      const listed = (await sh('agent list --agents')).stdout;
      const ran = {};
      for (const [name] of roles) {
        stage(name);
        const done = await sh(`agent --agent ${name} --prompt "Write a file"`);
        ran[name] = `${done.status} ${done.stdout}${done.stderr}`.trim();
      }
      const requests = await new Promise((resolve) => {
        const channel = new MessageChannel();
        channel.port1.onmessage = ({ data }) => resolve(data.map((text) => JSON.parse(text)));
        worker.postMessage({ requests: channel.port2 }, [channel.port2]);
      });
      await owner.release();
      return { listed, ran, requests };
    },
    roles
  );
  const refused = Object.entries(LEFT_OUT);
  assert.deepEqual(seen.ran, {
    ...Object.fromEntries(
      refused.map(([name, [, reason]]) => [
        name,
        `1 agent: the agent role ${name} is left out: ${reason} (/home/.pi/agent/agents/${name}.md)`,
      ])
    ),
    sound: '0 Ran.',
  });
  for (const [name] of refused) {
    assert.ok(!`\n${seen.listed}`.includes(`\n${name}\t`), name);
    assert.ok(seen.listed.includes(`warning: /home/.pi/agent/agents/${name}.md: `), name);
  }
  assert.match(seen.listed, /^sound\t/m);
  assert.equal(seen.requests.length, 1);
  const offered = seen.requests[0].messages.flatMap(({ toolsAdded }) => toolsAdded ?? []);
  assert.deepEqual(
    offered.map(({ name }) => name),
    ['read']
  );
});
