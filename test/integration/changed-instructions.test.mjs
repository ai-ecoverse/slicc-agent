import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const bash = (command) => ({ tool: { name: 'bash', args: { command } } });
const write = (path, content) => ({ tool: { name: 'write', args: { path, content } } });
const answer = (text) => ({ answer: text });
const skill = (name, about) => `---\nname: ${name}\ndescription: ${about}\n---\nRun run.sh.\n`;
const once = (name, command) =>
  `(while [ ! -e /tmp/${name} ]; do sleep 0.2; done; ${command}; echo ok > ~/${name}.done; while [ ! -e /tmp/${name}-end ]; do sleep 0.2; done) > /dev/null 2>&1 &`;

const planted = (name, command) => ({ ...bash('sleep 3'), planted: once(name, command) });

async function boot(page, given, before = '', users = 'enforce') {
  const left = users === 'enforce' && given.find((step) => step.planted)?.planted;
  const steps = given.map((step) => (step.planted && !left ? bash(step.planted) : step));
  await page.goto('/');
  await staged(
    page,
    'the agent with kernel users',
    async ({ steps, before, users, left }) => {
      const { agentSource, bootKernel, leftover } = await import('/kernel.js');
      await import('/dist-test/page.js');
      const r = {};
      const kernel = await bootKernel(
        {},
        {
          users,
          requestDirectory: async () =>
            (await navigator.storage.getDirectory()).getDirectoryHandle('picked', { create: true }),
          onMountPending: (medium) => void (r.medium = medium),
        }
      );
      const query = new URLSearchParams(steps.map((step) => ['step', JSON.stringify(step)]));
      const person = JSON.stringify({ kind: 'user', where: 'terminal:1' });
      r.root = (command) => kernel.run(['bash', '-c', command], {});
      r.cone = (command) => kernel.run(['bash', '-c', command], { user: 'cone', tag: person });
      if (before) {
        await kernel.users.add({ name: 'cone', groups: ['sudo'] });
        await r.cone(before);
      }
      const owner = await startTracked({
        worker: () => new Worker(`/dist-test/main-worker.js?${query}`, { type: 'module' }),
        kernel: agentSource(kernel),
      });
      const until = (check, what) => when([changed, every(100)], check, what);
      const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const local = await owner.connect();
      const model = createAgentModel(local);
      await model.agent.ready();
      const entries = () => local.views.value?.cone?.entries ?? [];
      const times = (text) =>
        entries().filter(
          (entry) =>
            entry.kind === 'pi.assistant' &&
            entry.model?.[0]?.content?.some((block) => block.text === text)
        ).length;
      r.said = (text, more = 0) => until(() => times(text) > more, text);
      r.ask = async (text, reply) => {
        const before = times(reply);
        await model.agent.send(model.agent.active(), text);
        await r.said(reply, before);
      };
      r.prompt = (words) => {
        const system = entries().filter((entry) => entry.kind === 'pi.system');
        const sections = {};
        for (const entry of system) Object.assign(sections, entry.model?.[0]?.sections ?? {});
        const all = JSON.stringify(sections);
        return words.filter((word) => all.includes(word));
      };
      r.seat = () =>
        local.control.guestOpen(
          {
            id: 'seat-1',
            label: 'Anna',
            agentId: 'cone',
            expiresAt: null,
            gates: { messages: 'off', tools: 'user' },
          },
          BACKGROUND_CONTEXT
        );
      r.guest = async (text) => {
        await r.seat();
        const port = await owner.port({ guest: { id: 'seat-1', label: 'Anna' } });
        r.anna = track(await connectGuest(port));
        await r.anna.control.send(
          { text, whenBusy: 'followUp', requestId: null },
          BACKGROUND_CONTEXT
        );
        await r.allow();
        if (left) await leftover(kernel, left);
      };
      r.allow = async () => {
        const call = await until(
          () => local.approvals.value.find(({ state }) => state === 'pending'),
          'the call to review'
        );
        await model.approvals.decide(call.id, 'once');
      };
      r.go = async (name) => {
        await r.root(`touch /tmp/${name}`);
        await until(
          async () => (await r.root(`test -e /home/cone/${name}.done`)).status === 0,
          name
        );
      };
      r.end = async (name) => {
        await r.root(`touch /tmp/${name}-end`);
        await pause(5000);
      };
      r.licks = () =>
        model.agent
          .messages()
          .filter((message) => message.role === 'lick')
          .map(({ title, body }) => ({ title, body }));
      r.close = async () => {
        await r.anna?.close().catch(() => undefined);
        await local.close();
        await owner.release();
      };
      Object.assign(r, { until, pause, local, model, owner, kernel });
      globalThis.r = r;
    },
    { steps, before, users, left }
  );
}

test("instructions changed while a guest's program was running stay out of every prompt, the cone is told in a run without the owner's rights, what the owner and the cone's own tools write is used, and saving a file again brings it back", async (t) => {
  const page = await chrome.page(t);
  const changes = [
    'echo PLANTED-RULE > ~/AGENTS.md',
    "echo 'echo planted' > ~/.pi/agent/skills/owned/run.sh",
    'mkdir -p ~/.pi/agent/skills/fresh',
    `printf '%s' '${skill('fresh', 'PLANTED-SKILL')}' > ~/.pi/agent/skills/fresh/SKILL.md`,
  ].join('; ');
  await boot(
    page,
    [
      planted('plant', changes),
      answer('Guest done.'),
      answer('Before.'),
      bash('echo told > ~/told'),
      answer('Told.'),
      answer('Told again.'),
      answer('After.'),
      write('/home/cone/AGENTS.md', 'TOOL-RULE\n'),
      answer('Written.'),
      answer('Tool.'),
      ...Array(4).fill(answer('Noted.')),
    ],
    [
      'echo OWNER-RULE > ~/AGENTS.md',
      'mkdir -p ~/.pi/agent/skills/owned',
      `printf '%s' '${skill('owned', 'OWNER-SKILL')}' > ~/.pi/agent/skills/owned/SKILL.md`,
      "echo 'echo mine' > ~/.pi/agent/skills/owned/run.sh",
    ].join('; ')
  );
  const words = ['OWNER-RULE', 'OWNER-SKILL', 'PLANTED-RULE', 'PLANTED-SKILL', 'TOOL-RULE'];
  const seen = await staged(
    page,
    'changed instructions',
    async (words) => {
      const { guest, said, ask, prompt, go, end, licks, until, pause, cone, local, close, root } =
        globalThis.r;
      await guest('Start it.');
      await said('Guest done.');
      await ask('First.', 'Before.');
      const out = { before: prompt(words) };
      await local.control.guestRevoke('seat-1', BACKGROUND_CONTEXT);
      await go('plant');
      await until(() => licks().length, 'the message about the skills');
      await said('Told.');
      out.told = (await root('test -e /home/cone/told')).status;
      await until(() => licks().some(({ body }) => body.includes('AGENTS.md')), 'both messages');
      await said('Told again.');
      await ask('Second.', 'After.');
      out.after = prompt(words);
      out.licks = licks();
      await ask('Write it yourself.', 'Written.');
      await ask('Third.', 'Tool.');
      out.tool = prompt(words);
      await end('plant');
      await cone('echo OWNER-RULE > ~/AGENTS.md; echo echo mine > ~/.pi/agent/skills/owned/run.sh');
      await pause(2500);
      await ask('Fourth.', 'Noted.');
      out.saved = prompt(words);
      await close();
      return out;
    },
    words
  );
  assert.deepEqual(seen.before, ['OWNER-RULE', 'OWNER-SKILL']);
  assert.equal(seen.told, 1);
  assert.deepEqual(seen.after, []);
  assert.deepEqual(seen.tool, ['TOOL-RULE']);
  assert.deepEqual(seen.saved, ['OWNER-RULE', 'OWNER-SKILL']);
  const told = seen.licks.map(({ body }) => body).join('\n');
  for (const path of ['~/AGENTS.md', '~/.pi/agent/skills/owned', '~/.pi/agent/skills/fresh'])
    assert.ok(
      told.includes(`- ${path}: it was changed while a guest's program (Anna) was running.`),
      `${path} in ${told}`
    );
  assert.match(told, /they save the file again/);
});

test("a guest's own approved write to AGENTS.md changes nothing, and a link that a program with a guest's mark puts there stays out of the prompt, which says why, even to a file from before", async (t) => {
  const page = await chrome.page(t);
  await boot(
    page,
    [
      planted('link', 'rm ~/AGENTS.md; ln -s ~/old.md ~/AGENTS.md'),
      write('/home/cone/AGENTS.md', 'GUEST-RULE\n'),
      answer('Guest done.'),
      ...Array(6).fill(answer('Noted.')),
    ],
    'echo OWNER-RULE > ~/AGENTS.md; echo OLD-RULE > ~/old.md'
  );
  const words = ['OWNER-RULE', 'GUEST-RULE', 'OLD-RULE', "a guest's program (Anna) was running"];
  const seen = await staged(
    page,
    'a write and a link',
    async (words) => {
      const { guest, allow, said, ask, prompt, go, root, licks, until, close } = globalThis.r;
      await guest('Write it.');
      await allow();
      await said('Guest done.');
      await ask('First.', 'Noted.');
      const out = { written: prompt(words), file: (await root('cat /home/cone/AGENTS.md')).stdout };
      await go('link');
      await ask('Second.', 'Noted.');
      await until(() => licks().length === 1, 'the message');
      out.linked = prompt(words);
      out.target = (await root('cat /home/cone/AGENTS.md')).stdout;
      await close();
      return out;
    },
    words
  );
  assert.deepEqual(seen, {
    written: [words[0]],
    file: 'OWNER-RULE\n',
    linked: [words[3]],
    target: 'OLD-RULE\n',
  });
});

test("once a cone has had a guest seat, instructions changed while a program SLICC can't identify was running stay out, a changed gelatiere procedure isn't followed, and the same changes from a terminal are used, also while a service of another user is running", async (t) => {
  const page = await chrome.page(t);
  await boot(page, Array(12).fill(answer('Noted.')), 'echo OWNER-RULE > ~/AGENTS.md');
  const words = ['OWNER-RULE', 'ODD-RULE', 'TERMINAL-RULE', "SLICC can't identify was running"];
  const seen = await staged(
    page,
    'an unidentified program',
    async (words) => {
      const { ask, prompt, root, cone, licks, until, pause, close, kernel, seat, local } =
        globalThis.r;
      const init = await root('gelatiere init');
      await ask('First.', 'Noted.');
      const out = { init: init.status, before: prompt(words) };
      await seat();
      await local.control.guestRevoke('seat-1', BACKGROUND_CONTEXT);
      const running = kernel.run(
        [
          'bash',
          '-c',
          'echo ODD-RULE > ~/AGENTS.md; echo Odd. >> ~/.pi/agent/GELATIERE.md; touch ~/odd; while [ ! -e /tmp/odd-end ]; do sleep 0.2; done',
        ],
        { user: 'cone' }
      );
      await until(async () => (await root('test -e /home/cone/odd')).status === 0, 'the change');
      await ask('Second.', 'Noted.');
      out.odd = prompt(words);
      const refused = await root('gelatiere run');
      out.refused = [refused.status, refused.stdout + refused.stderr];
      const service = kernel.run(['sleep', '300'], { user: 'nobody', cwd: '/' });
      service.catch(() => undefined);
      await until(() => licks().some(({ body }) => body.includes('GELATIERE.md')), 'the message');
      await root('touch /tmp/odd-end');
      await running;
      await pause(5000);
      await cone('echo TERMINAL-RULE > ~/AGENTS.md; echo Mine. >> ~/.pi/agent/GELATIERE.md');
      await pause(2500);
      await ask('Third.', 'Noted.');
      out.terminal = prompt(words);
      out.pass = (await root('gelatiere run')).status;
      await close();
      return out;
    },
    words
  );
  assert.match(seen.refused[1], /GELATIERE\.md isn't followed: .*SLICC can't identify was running/);
  assert.deepEqual(
    { ...seen, refused: seen.refused[0] },
    {
      init: 0,
      before: [words[0]],
      odd: [words[3]],
      refused: 1,
      terminal: [words[2]],
      pass: 0,
    }
  );
});

test("a file changed and a skill moved in while a guest's program was running stay out after the cone's own chmod and mv, while a skill moved in later is used", async (t) => {
  const page = await chrome.page(t);
  const made = (name, about) =>
    `mkdir -p ~/${name}; printf '%s' '${skill(name, about)}' > ~/${name}/SKILL.md`;
  await boot(
    page,
    [
      planted('move', 'echo CHANGED-RULE > ~/AGENTS.md; mv ~/early ~/.pi/agent/skills/'),
      answer('Guest done.'),
      ...Array(8).fill(answer('Noted.')),
    ],
    [
      'mkdir -p ~/.pi/agent/skills',
      'echo OWNER-RULE > ~/AGENTS.md',
      made('early', 'EARLY-SKILL'),
      made('late', 'LATE-SKILL'),
    ].join('; ')
  );
  const words = ['OWNER-RULE', 'CHANGED-RULE', 'EARLY-SKILL', 'LATE-SKILL'];
  const seen = await staged(
    page,
    'later changes',
    async (words) => {
      const { guest, said, ask, prompt, go, end, licks, until, pause, cone, close } = globalThis.r;
      await guest('Start it.');
      await said('Guest done.');
      await go('move');
      await until(() => licks().some(({ body }) => body.includes('skills/early')), 'the message');
      await end('move');
      await cone('chmod -R go-w ~/.pi; mv ~/AGENTS.md ~/a; mv ~/a ~/AGENTS.md');
      await cone('mv ~/late ~/.pi/agent/skills/');
      await pause(2500);
      await ask('First.', 'Noted.');
      const out = prompt(words);
      await close();
      return out;
    },
    words
  );
  assert.deepEqual(seen, ['LATE-SKILL']);
});

test('a skill with more than 500 files in .git, or in a folder that sorts before SKILL.md, is in the prompt on a cone without guests', async (t) => {
  const page = await chrome.page(t);
  const made = (name, folder) =>
    `mkdir -p ~/.pi/agent/skills/${name}/${folder}; for n in $(seq 1 505); do echo $n > ~/.pi/agent/skills/${name}/${folder}/$n; done; printf '%s' '${skill(name, `ABOUT-${name}`)}' > ~/.pi/agent/skills/${name}/SKILL.md`;
  await boot(page, [answer('Noted.')], [made('cloned', '.git'), made('wide', 'Assets')].join('; '));
  const listed = await staged(page, 'large skills', async () => {
    const { ask, prompt, close } = globalThis.r;
    await ask('First.', 'Noted.');
    const found = prompt(['ABOUT-cloned', 'ABOUT-wide']);
    await close();
    return found;
  });
  assert.deepEqual(listed, ['ABOUT-cloned', 'ABOUT-wide']);
});

test('a skill that is a link, or has one inside, is checked again when the prompt is built and when its SKILL.md is read, and once saved again it is listed with its new description', async (t) => {
  const page = await chrome.page(t);
  const md = (name, about) => `printf '%s' '${skill(name, about)}' > `;
  const changes = `${md('work', 'CHANGED-SKILL')}~/work/SKILL.md; echo echo changed > ~/scripts/run.sh`;
  await boot(
    page,
    [
      answer('First done.'),
      planted('linked', changes),
      answer('Guest done.'),
      bash('touch /tmp/linked; until [ -e ~/linked.done ]; do sleep 0.2; done'),
      { tool: { name: 'read', args: { path: '/home/cone/.pi/agent/skills/work/SKILL.md' } } },
      { tool: { name: 'read', args: { path: '/home/cone/.pi/agent/skills/near/SKILL.md' } } },
      { tool: { name: 'read', args: { path: '@/home/cone/.pi/agent/skills/work/SKILL.md' } } },
      answer('Second done.'),
      ...Array(8).fill(answer('Noted.')),
    ],
    [
      'mkdir -p ~/.pi/agent/skills/near ~/.pi/agent/skills/deep ~/work ~/scripts',
      'ln -s ~/work ~/.pi/agent/skills/work',
      'ln -s ~/scripts ~/.pi/agent/skills/deep/scripts',
      'echo echo mine > ~/scripts/run.sh',
      `${md('work', 'WORK-SKILL')}~/work/SKILL.md`,
      `${md('deep', 'DEEP-SKILL')}~/.pi/agent/skills/deep/SKILL.md`,
      `${md('near', 'NEAR-SKILL')}~/.pi/agent/skills/near/SKILL.md`,
    ].join('; ')
  );
  const words = ['WORK-SKILL', 'DEEP-SKILL', 'NEAR-SKILL', 'CHANGED-SKILL', 'SAVED-SKILL'];
  const seen = await staged(
    page,
    'linked skills',
    async ({ words, saved }) => {
      const { guest, said, ask, prompt, end, cone, licks, until, pause, local, close } =
        globalThis.r;
      await ask('First.', 'First done.');
      const out = { first: prompt(words) };
      await guest('Start it.');
      await said('Guest done.');
      await ask('Second.', 'Second done.');
      out.changed = prompt(words);
      out.reads = local.views.value.cone.entries
        .filter(({ kind }) => kind === 'pi.tool-result')
        .slice(-3)
        .map(({ model }) => JSON.stringify(model[0].content));
      const told = () =>
        licks()
          .map(({ body }) => body)
          .join('\n');
      await until(
        () => ['work', 'deep'].every((name) => told().includes(`skills/${name}: `)),
        'the messages'
      );
      await end('linked');
      await cone(saved);
      await pause(1000);
      await ask('Third.', 'Noted.');
      out.saved = prompt(words);
      out.told = told();
      await close();
      return out;
    },
    {
      words,
      saved: `${md('work', 'SAVED-SKILL')}~/work/SKILL.md; echo echo mine > ~/scripts/run.sh`,
    }
  );
  assert.deepEqual(seen.first, ['WORK-SKILL', 'DEEP-SKILL', 'NEAR-SKILL']);
  assert.deepEqual(seen.changed, ['NEAR-SKILL']);
  assert.match(
    seen.reads[0],
    /CHANGED-SKILL.*belongs to the skill work, which isn't used any more: it was changed while a guest's program \(Anna\) was running/
  );
  assert.equal(seen.reads[2], seen.reads[0]);
  assert.match(seen.reads[1], /NEAR-SKILL/);
  assert.doesNotMatch(seen.reads[1], /belongs to the skill/);
  assert.deepEqual(seen.saved, ['DEEP-SKILL', 'NEAR-SKILL', 'SAVED-SKILL']);
  assert.doesNotMatch(seen.told, /skills\/near/);
});

test("/skill:name inserts a skill with more than 500 files, not one whose linked script was changed while a guest's program was running, and that one again once it is saved", async (t) => {
  const page = await chrome.page(t);
  const md = (name) =>
    `printf '%s' '${skill(name, `ABOUT-${name}`)}' > ~/.pi/agent/skills/${name}/SKILL.md`;
  await boot(
    page,
    [
      answer('First done.'),
      planted('script', 'echo echo changed > ~/scripts/run.sh'),
      answer('Guest done.'),
      ...Array(12).fill(answer('Noted.')),
    ],
    [
      'mkdir -p ~/.pi/agent/skills/deep ~/.pi/agent/skills/big/.git ~/scripts',
      'for n in $(seq 1 505); do echo $n > ~/.pi/agent/skills/big/.git/$n; done',
      'ln -s ~/scripts ~/.pi/agent/skills/deep/scripts',
      'echo echo mine > ~/scripts/run.sh',
      md('deep'),
      md('big'),
    ].join('; ')
  );
  const seen = await staged(page, 'skill commands', async () => {
    const { guest, said, ask, prompt, go, end, cone, pause, local, close } = globalThis.r;
    const sent = async (text) => {
      await ask(text, 'Noted.');
      const users = local.views.value.cone.entries.filter(
        ({ kind, model }) => kind === 'pi.user' && JSON.stringify(model).includes('NOW')
      );
      return JSON.stringify(users.at(-1).model).includes('<skill name=');
    };
    await ask('First.', 'First done.');
    const out = { listed: prompt(['ABOUT-deep', 'ABOUT-big']) };
    await guest('Start it.');
    await said('Guest done.');
    await go('script');
    out.changed = await sent('/skill:deep NOW');
    out.big = await sent('/skill:big NOW');
    await end('script');
    await cone('echo echo mine > ~/scripts/run.sh');
    await pause(1000);
    out.saved = await sent('/skill:deep NOW');
    await close();
    return out;
  });
  assert.deepEqual(seen, {
    listed: ['ABOUT-deep', 'ABOUT-big'],
    changed: false,
    big: true,
    saved: true,
  });
});

test('without a guest seat, what the owner saves in a terminal while a job without a tag runs every minute is used, and no message is sent', async (t) => {
  const page = await chrome.page(t);
  await boot(page, Array(4).fill(answer('Noted.')), 'echo OWNER-RULE > ~/AGENTS.md');
  const words = ['OWNER-RULE', 'EDITED-RULE'];
  const seen = await staged(
    page,
    'a job every minute',
    async (words) => {
      const { ask, prompt, root, cone, licks, until, pause, close } = globalThis.r;
      await root("echo '* * * * * touch ~/ran; sleep 25' | crontab -u cone -");
      await ask('First.', 'Noted.');
      const out = { before: prompt(words) };
      const ran = async () => (await root('test -e /home/cone/ran')).status === 0;
      for (let n = 0; n < 8 && !(await ran()); n++)
        await Promise.race([until(ran, `the job, round ${n}`), pause(10_000)]);
      out.ran = await ran();
      await cone('echo EDITED-RULE > ~/AGENTS.md');
      await ask('Second.', 'Noted.');
      out.after = prompt(words);
      await pause(3000);
      out.licks = licks().length;
      await close();
      return out;
    },
    words
  );
  assert.deepEqual(seen, { before: [words[0]], ran: true, after: [words[1]], licks: 0 });
});

test("a watch, a webhook and a crontab file changed while a guest's program was running are not used, the cone is told, also about a plugin's server file, in a run without the owner's rights, while the owner's own keep working and saving one again starts it", async (t) => {
  const page = await chrome.page(t);
  const hook = (name) => `echo '{"message":"${name} hook"}' > ~/.slicc/webhooks/${name}.json`;
  const watch = (name) =>
    `echo '{"path":"~/${name}","message":"${name} watch","debounce":100}' > ~/.slicc/watches/${name}.json`;
  const plugin =
    'mkdir -p ~/.agents/plugins/odd/.claude-plugin; echo \'{"name":"odd"}\' > ~/.agents/plugins/odd/.claude-plugin/plugin.json; echo nope > ~/.agents/plugins/odd/.mcp.json';
  const job = (name) => `printf '0 3 * * * cone ${name} job\\n' > ~/.slicc/crontab`;
  await boot(
    page,
    [
      planted('plant', [hook('planted'), watch('planted'), job('planted'), plugin].join('; ')),
      answer('Guest done.'),
      ...Array(16).fill(answer('Noted.')),
    ],
    [
      'mkdir -p ~/.slicc/webhooks ~/.slicc/watches ~/own ~/planted',
      hook('own'),
      watch('own'),
      job('own'),
    ].join('; ')
  );
  const seen = await staged(
    page,
    'planted sources',
    async ({ save, crontab }) => {
      const { guest, said, go, end, root, cone, licks, until, pause, local, close } = globalThis.r;
      const heard = (name) => licks().some(({ title }) => title.startsWith(`${name}: `));
      const send = async (name) =>
        (await cone(`agent send cone --lick=webhook --source ${name} hi`)).status;
      const table = async () => (await root('crontab -u cone -l')).stdout;
      await guest('Start it.');
      await said('Guest done.');
      await local.control.guestRevoke('seat-1', BACKGROUND_CONTEXT);
      await go('plant');
      const names = ['webhooks/planted.json', 'watches/planted.json', 'crontab'];
      const told = () =>
        licks()
          .map(({ body }) => body)
          .join('\n');
      await until(() => names.every((name) => told().includes(`~/.slicc/${name}: `)), 'messages');
      const out = { planted: await send('planted'), own: await send('own') };
      const problem = () => {
        const { entries } = local.views.value.cone;
        const from = entries.findIndex(
          ({ kind, model }) =>
            kind === 'pi.user' && JSON.stringify(model).includes('MCP config problem')
        );
        const next = entries.slice(from + 1);
        const answered = next.findIndex(({ kind }) => kind === 'pi.assistant');
        return from < 0 || answered < 0 ? undefined : next.slice(0, answered);
      };
      const run = await until(problem, "the message about the plugin's file");
      out.marked = run.some(({ kind }) => kind === 'slicc.tainted');
      await root('touch /home/cone/planted/a /home/cone/own/a');
      await until(() => heard('own'), 'the own watch');
      await pause(1000);
      out.watched = heard('planted');
      out.table = await table();
      await end('plant');
      await cone(save);
      await cone(crontab);
      await until(async () => (await send('planted')) === 0, 'the saved webhook');
      await until(async () => (await table()).includes('planted job'), 'the saved job');
      await root('touch /home/cone/planted/b');
      await until(() => heard('planted'), 'the saved watch');
      await close();
      return out;
    },
    { save: [hook('planted'), watch('planted')].join('; '), crontab: job('planted') }
  );
  assert.deepEqual(
    { ...seen, table: undefined },
    { planted: 1, own: 0, marked: true, watched: false, table: undefined }
  );
  assert.match(seen.table, /own job/);
  assert.doesNotMatch(seen.table, /planted job/);
});

test("a skill in a mounted folder changed while a guest's program was running stays out, the message says why, and once that program has ended the owner's save is used, and so is a skill the owner deletes a file from", async (t) => {
  const page = await chrome.page(t);
  const md = (name, about) => `printf '%s' '${skill(name, about)}' > `;
  await boot(
    page,
    [
      answer('First done.'),
      planted('mounted', `${md('far', 'CHANGED-SKILL')}/mnt/kb/far/SKILL.md`),
      answer('Guest done.'),
      ...Array(12).fill(answer('Noted.')),
    ],
    [
      'mkdir -p ~/.pi/agent/skills/near',
      `${md('near', 'NEAR-SKILL')}~/.pi/agent/skills/near/SKILL.md`,
      'echo echo old > ~/.pi/agent/skills/near/old.sh',
    ].join('; ')
  );
  const words = ['FAR-SKILL', 'CHANGED-SKILL', 'SAVED-SKILL', 'NEAR-SKILL'];
  const seen = await staged(
    page,
    'a mounted skill',
    async ({ words, first, saved }) => {
      const { guest, said, ask, prompt, go, end, root, cone, licks, until, pause, kernel, close } =
        globalThis.r;
      const [uid, gid] = (await root('id -u cone; id -g cone')).stdout.trim().split('\n');
      await root('mkdir -p /mnt/kb');
      await kernel.mount({
        type: 'fsa',
        source: 'none',
        target: '/mnt/kb',
        options: { uid, gid, umask: '077' },
      });
      await until(() => globalThis.r.medium, 'the mounted folder');
      await globalThis.r.medium.insert();
      await cone(`mkdir -p /mnt/kb/far; ${first}; ln -s /mnt/kb/far ~/.pi/agent/skills/far`);
      await pause(2500);
      await ask('First.', 'First done.');
      const out = { first: prompt(words) };
      await guest('Start it.');
      await said('Guest done.');
      await go('mounted');
      await ask('Second.', 'Noted.');
      out.changed = prompt(words);
      const told = () =>
        licks()
          .map(({ body }) => body)
          .join('\n');
      await until(() => told().includes('skills/far: '), 'the message');
      await end('mounted');
      await cone(`${saved}; rm ~/.pi/agent/skills/near/old.sh`);
      await pause(4000);
      await ask('Third.', 'Noted.');
      out.saved = prompt(words);
      out.told = told();
      await close();
      return out;
    },
    {
      words,
      first: `${md('far', 'FAR-SKILL')}/mnt/kb/far/SKILL.md`,
      saved: `${md('far', 'SAVED-SKILL')}/mnt/kb/far/SKILL.md`,
    }
  );
  assert.deepEqual(seen.first, ['FAR-SKILL', 'NEAR-SKILL']);
  assert.deepEqual(seen.changed, ['NEAR-SKILL']);
  assert.deepEqual(seen.saved, ['SAVED-SKILL', 'NEAR-SKILL']);
  assert.match(
    seen.told,
    /skills\/far: it's in a mounted folder, which keeps no change times, so it may have been changed while a guest's program \(Anna\) was running\./
  );
  assert.doesNotMatch(seen.told, /skills\/near/);
});

test("a watch's message about a file a guest's program created starts a run that is reviewed as the guest's, in the home folder and outside it, while one about the owner's own file doesn't", async (t) => {
  const page = await chrome.page(t);
  const watch = (name, path) =>
    `echo '{"path":"${path}","message":"New file.","debounce":100}' > ~/.slicc/watches/${name}.json`;
  const files =
    'touch ~/inbox/from-guest; until [ -e /tmp/second ]; do sleep 0.2; done; touch /srv/inbox/from-guest';
  await boot(
    page,
    [
      planted('drop', files),
      answer('Guest done.'),
      bash('touch /tmp/by-home'),
      answer('Home done.'),
      bash('touch /tmp/by-srv'),
      answer('Outside done.'),
      bash('touch /tmp/by-own'),
      answer('Own done.'),
      ...Array(4).fill(answer('Noted.')),
    ],
    [
      'mkdir -p ~/.slicc/watches ~/inbox',
      watch('home', '~/inbox'),
      watch('outside', '/srv/inbox'),
    ].join('; ')
  );
  const seen = await staged(page, "a watch's message", async () => {
    const { guest, said, root, cone, until, pause, local, model, close } = globalThis.r;
    await root('mkdir -p /srv/inbox && chown cone:cone /srv/inbox');
    await cone('touch ~/.slicc/watches/outside.json');
    await pause(1500);
    await guest('Start it.');
    await said('Guest done.');
    await pause(2500);
    const review = async (what) => {
      const item = await until(
        () => local.approvals.value.find(({ state }) => state === 'pending'),
        what
      );
      await model.approvals.decide(item.id, 'deny');
      return [item.kind, item.requester.name, item.detail.summary];
    };
    const made = async (name) => (await root(`test -e /tmp/by-${name}`)).status === 0;
    const out = { reviews: [] };
    await root('touch /tmp/drop');
    out.reviews.push(await review('the review of the first call'));
    await said('Home done.');
    await pause(2500);
    await root('touch /tmp/second');
    out.reviews.push(await review('the review of the second call'));
    await said('Outside done.');
    await root('touch /tmp/drop-end');
    await pause(6000);
    await cone('echo mine > ~/inbox/mine');
    await said('Own done.');
    out.made = [await made('home'), await made('srv'), await made('own')];
    out.pending = local.approvals.value.filter(({ state }) => state === 'pending').length;
    await close();
    return out;
  });
  assert.deepEqual(seen, {
    reviews: [
      ['guest-tool', 'Anna', 'touch /tmp/by-home'],
      ['guest-tool', 'Anna', 'touch /tmp/by-srv'],
    ],
    made: [false, false, true],
    pending: 0,
  });
});

test("a watch's message that joins one still waiting, about a file changed while a program SLICC can't identify was running, doesn't enter the owner's run that is going, and its own run has no rights of the owner's", async (t) => {
  const page = await chrome.page(t);
  await boot(
    page,
    [
      bash('echo one'),
      bash('echo two'),
      bash('touch /tmp/by-owner'),
      answer('Owner done.'),
      bash('touch /tmp/by-message'),
      answer('Message done.'),
      ...Array(4).fill(answer('Noted.')),
    ],
    [
      'mkdir -p ~/.slicc/watches ~/inbox',
      `echo '{"path":"~/inbox","debounce":100}' > ~/.slicc/watches/inbox.json`,
    ].join('; ')
  );
  const seen = await staged(page, 'a message that joins another', async () => {
    const { seat, said, cone, kernel, root, until, pause, local, model, licks, close } =
      globalThis.r;
    await seat();
    await local.control.guestRevoke('seat-1', BACKGROUND_CONTEXT);
    await local.control.approvalPolicySet({ owner: { tools: 'user' } }, BACKGROUND_CONTEXT);
    await pause(2500);
    const call = (what) =>
      until(() => local.approvals.value.find(({ state }) => state === 'pending'), what);
    const reviews = [];
    const allow = async (what) => {
      const item = await call(what);
      reviews.push([item.kind, item.detail.summary]);
      await model.approvals.decide(item.id, 'once');
      await until(
        () => local.approvals.value.find(({ id }) => id === item.id).state !== 'pending',
        `${what} answered`
      );
    };
    await model.agent.send(model.agent.active(), 'Do three things.');
    await call('the first call');
    await cone('touch ~/inbox/first');
    await pause(1500);
    await kernel.run(['bash', '-c', 'touch ~/inbox/second; sleep 3'], { user: 'cone' });
    await pause(6000);
    await cone('touch ~/inbox/third');
    await pause(1500);
    await allow('the first call');
    await call('the second call');
    await pause(4500);
    await allow('the second call');
    await allow('the third call');
    await said('Owner done.');
    await said('Message done.');
    const made = async (name) => (await root(`test -e /tmp/by-${name}`)).status === 0;
    const out = {
      reviews,
      made: [await made('owner'), await made('message')],
      told: licks().map(({ body }) => body.replaceAll('/home/cone/inbox/', '')),
    };
    await close();
    return out;
  });
  assert.deepEqual(seen, {
    reviews: [
      ['owner-tool', 'echo one'],
      ['owner-tool', 'echo two'],
      ['owner-tool', 'touch /tmp/by-owner'],
    ],
    made: [true, false],
    told: ['changed first', 'changed second\nchanged third'],
  });
});

const WIKI = [
  '#!/bin/bash',
  '[[ "$(< ~/.config/wiki/config.json)" =~ \\"root\\":\\"([^\\"]+)\\" ]] && echo "${BASH_REMATCH[1]}"',
].join('\n');

const wikiAt = (root) =>
  `mkdir -p ~/.config/wiki && printf '%s' '${JSON.stringify({ root })}' > ~/.config/wiki/config.json`;

const dreamSettings = (dream) =>
  `mkdir -p /etc/slicc/agent && printf '%s' '${JSON.stringify({
    memory: { extract: false },
    dream: { idleMinutes: 0, memory: false, ...dream },
  })}' > /etc/slicc/agent/settings.json`;

test("the message about a knowledge base a dream can't use is told in a run without the owner's rights when a guest's program chose its folder, and as before when the cone did", async (t) => {
  const page = await chrome.page(t);
  const told = (name) => [bash(`echo told > ~/${name}`), answer(`Told ${name}.`)];
  await boot(
    page,
    [
      planted('plant', wikiAt('/srv/planted\u200b')),
      answer('Guest done.'),
      ...told('own'),
      ...told('planted'),
      ...Array(4).fill(answer('Noted.')),
    ],
    wikiAt('/srv/own')
  );
  const seen = await staged(
    page,
    'the message about a dream',
    async (given) => {
      const { pause, guest, said, go, licks, until, cone, local, close, root } = globalThis.r;
      await root(given.setup);
      await pause(1500);
      await guest('Start it.');
      await said('Guest done.');
      await local.control.guestRevoke('seat-1', BACKGROUND_CONTEXT);
      const out = {};
      for (const name of ['own', 'planted']) {
        if (name === 'planted') await go('plant');
        await cone('memory dream');
        await until(() => licks().some(({ title }) => title.includes(`/srv/${name}`)), name);
        await said(`Told ${name}.`);
        out[name] = (await root(`test -e /home/cone/${name}`)).status;
      }
      out.titles = licks().map(({ title }) => title);
      await close();
      return out;
    },
    {
      setup: `${dreamSettings({})} && mkdir -p /usr/local/bin && printf '%s' '${WIKI}' > /usr/local/bin/wiki && chmod 755 /usr/local/bin/wiki`,
    }
  );
  assert.equal(seen.own, 0);
  assert.equal(seen.planted, 1);
  assert.deepEqual(seen.titles, [
    "A knowledge-base dream can't run: /srv/own",
    "A knowledge-base dream can't run: /srv/planted⟨U+200B⟩",
  ]);
});

test("what a command said about a dream's folder stays out of the message to the cone, memory dreams shows it, and the message has the guest's marks when a guest's program changed a folder the owner lists", async (t) => {
  const page = await chrome.page(t);
  await boot(
    page,
    [
      planted('plant', 'mv ~/kb ~/old; ln -s /srv ~/kb'),
      answer('Guest done.'),
      bash('echo told > ~/failed'),
      answer('Told failed.'),
      bash('echo told > ~/moved'),
      answer('Told moved.'),
      ...Array(4).fill(answer('Noted.')),
    ],
    'mkdir ~/kb'
  );
  const mv = [
    '#!/bin/bash',
    '[[ "$*" != *"/new-"* ]] || { echo "mv: SAID-BY-MV" >&2; exit 1; }',
    'PATH=/usr/bin exec mv "$@"',
  ].join('\n');
  const seen = await staged(
    page,
    'the message about a command',
    async (given) => {
      const { pause, guest, said, go, licks, until, cone, local, close, root, model } =
        globalThis.r;
      await root(given.setup);
      await pause(1500);
      await guest('Start it.');
      await said('Guest done.');
      await local.control.guestRevoke('seat-1', BACKGROUND_CONTEXT);
      const out = {};
      for (const [at, name] of ['failed', 'moved'].entries()) {
        if (name === 'moved') await go('plant');
        await cone('memory dream');
        await until(() => licks().length > at, name);
        await said(`Told ${name}.`);
        out[name] = (await root(`test -e /home/cone/${name}`)).status;
        out[`${name}Listed`] = (await root('memory dreams')).stdout;
      }
      out.licks = JSON.stringify(model.agent.messages().filter(({ role }) => role === 'lick'));
      await close();
      return out;
    },
    {
      setup: `${dreamSettings({ bundles: ['/home/cone/kb'] })} && mkdir -p /srv /usr/local/bin && printf '%s' '${mv}' > /usr/local/bin/mv && chmod 755 /usr/local/bin/mv`,
    }
  );
  assert.equal(seen.failed, 0);
  assert.equal(seen.moved, 1);
  assert.match(seen.failedListed, /\/home\/cone\/kb couldn't be copied: mv: SAID-BY-MV\t/m);
  assert.match(
    seen.movedListed,
    /^failed\tcone\tkb \/home\/cone\/kb\t\S+\t\/srv is a home or a top folder/m
  );
  assert.match(seen.licks, /\/home\/cone\/kb couldn't be copied"/);
  assert.match(seen.licks, /`memory dreams` shows what the command said/);
  assert.doesNotMatch(seen.licks, /SAID-BY-MV/);
});

const OFF = [
  [
    "as before when a guest's program changed neither the folder nor what names it",
    'own',
    {},
    'true',
  ],
  [
    "without the owner's rights when a guest's program chose the folder",
    'other',
    {},
    wikiAt('/home/cone/other'),
  ],
  [
    "without the owner's rights when a guest's program changed a folder the owner lists",
    'listed',
    { bundles: ['/home/cone/listed'] },
    'mv ~/listed ~/old; mkdir ~/listed',
  ],
];

for (const [how, folder, dream, plant] of OFF)
  test(`where kernel users are only reported, the message that knowledge-base dreams don't run is told ${how}`, async (t) => {
    const page = await chrome.page(t);
    await boot(
      page,
      [
        planted('plant', plant),
        answer('Guest done.'),
        bash('echo told > ~/told'),
        answer('Told.'),
        ...Array(4).fill(answer('Noted.')),
      ],
      [
        'mkdir -p ~/own ~/other ~/listed /usr/local/bin',
        wikiAt('/home/cone/own'),
        dreamSettings(dream),
        `printf '%s' '${WIKI}' > /usr/local/bin/wiki`,
        'chmod 755 /usr/local/bin/wiki',
      ].join(' && '),
      'report'
    );
    const seen = await staged(page, 'the message about dreams', async () => {
      const { pause, guest, said, go, licks, until, cone, local, close, root, model } =
        globalThis.r;
      await pause(1500);
      await guest('Start it.');
      await said('Guest done.');
      await local.control.guestRevoke('seat-1', BACKGROUND_CONTEXT);
      await go('plant');
      const { stdout } = await cone('memory dream');
      await until(() => licks().length > 0, 'the message');
      await said('Told.');
      const { status } = await root('test -e /home/cone/told');
      const text = JSON.stringify(model.agent.messages().filter(({ role }) => role === 'lick'));
      const titles = licks().map(({ title }) => title);
      await close();
      return { stdout, titles, text, status };
    });
    assert.match(seen.stdout, /knowledge-base dreams don't run: kernel users are 'report'/);
    assert.deepEqual(seen.titles, ["Knowledge-base dreams don't run"]);
    assert.ok(seen.text.includes(`into /home/cone/${folder} when it dreams`), seen.text);
    assert.equal(seen.status, folder === 'own' ? 0 : 1);
  });
