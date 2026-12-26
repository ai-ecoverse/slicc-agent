import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const SPOOLS = '/var/lib/slicc/agent/requests';

const helpers = () => {
  window.boot = async (steps = []) => {
    window.steps = steps;
    const query = () =>
      window.steps.map((step) => `&step=${encodeURIComponent(JSON.stringify(step))}`).join('');
    const { bootKernel } = await import('/kernel.js');
    await import('/dist-test/page.js');
    const kernel = await bootKernel({}, { users: 'enforce' });
    window.kernel = kernel;
    window.sh = (command, user) =>
      kernel.run(
        ['bash', '-c', command],
        user ? { user, tag: JSON.stringify({ kind: 'user', where: 'terminal:1' }) } : {}
      );
    window.owner = await startTracked({
      worker: () => {
        window.worker = new Worker(`/dist-test/main-worker.js?persist=/spools-restart${query()}`, {
          type: 'module',
        });
        return window.worker;
      },
      kernel: {
        connect: async (options) => {
          if (options?.user === 'cone-2' && window.busy?.() === true) throw new Error('busy');
          const port = await kernel.connect(options?.user ? { user: options.user } : undefined);
          return window.reads ? window.through(port, options?.user) : port;
        },
        users: kernel.users,
      },
    });
    window.connect = async () => {
      window.model = createAgentModel(await window.owner.connect(), { storage: localStorage });
      window.agent = window.model.agent;
      await window.agent.ready();
    };
    await window.connect();
  };
  window.through = (port, user) => {
    const { port1: near, port2: far } = new MessageChannel();
    const moved = ({ port }) => (port instanceof MessagePort ? [port] : []);
    near.addEventListener('message', async ({ data }) => {
      const { id, op, method, args } = data;
      const code = op === 'fs' && method === 'readFile' && (await window.reads(user, args[0]));
      if (code) near.postMessage({ id, error: code, code });
      else port.postMessage(data, moved(data));
    });
    port.addEventListener('message', ({ data }) => near.postMessage(data, moved(data)));
    near.addEventListener('close', () => port.close());
    port.addEventListener('close', () => near.close());
    near.start();
    port.start();
    return far;
  };
  window.spools = async () =>
    (
      await window.sh(
        `stat -c '%n %U:%G %a' ${SPOOLS}/cone-2 ${SPOOLS}/cone-3/out ${SPOOLS}/cone-4/in ${SPOOLS}/cone-5/out`
      )
    ).stdout;
  window.ctimes = async () =>
    (await window.sh(`stat -c '%n %z' ${SPOOLS}/cone-5 ${SPOOLS}/cone-5/in ${SPOOLS}/cone-5/out`))
      .stdout;
  window.answers = async () => {
    const out = {};
    for (const user of ['cone-2', 'cone-3', 'cone-4', 'cone-5']) {
      const { status, stdout, stderr } = await window.sh('agent list --cones', user);
      out[user] =
        status === 0 && stdout.includes(`${user}\t`) ? 'served' : `${status} ${stdout}${stderr}`;
    }
    return out;
  };
};

test('a worker restart puts back the spools that lost their folder or mode, never chowns or chmods the spools in place again, and serves every cone’s agent command', {
  timeout: 240000,
}, async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.init(`() => { window.SPOOLS = ${JSON.stringify(SPOOLS)}; }`);
  await page.goto('/');
  await staged(page, 'the agent', () => window.boot());
  const seen = await staged(page, 'the restart', async () => {
    for (const name of ['second', 'third', 'fourth', 'fifth']) await window.agent.createCone(name);
    const placed = [
      `${SPOOLS}/cone-2 cone-2:cone-2 700`,
      `${SPOOLS}/cone-3/out cone-3:cone-3 700`,
      `${SPOOLS}/cone-4/in cone-4:cone-4 700`,
      `${SPOOLS}/cone-5/out cone-5:cone-5 700`,
      '',
    ].join('\n');
    await when(
      [every(100)],
      async () => (await window.spools()) === placed,
      'the new cones’ spools'
    );
    const before = await window.spools();
    const untouched = await window.ctimes();
    const broken = await window.sh(
      `chmod 755 ${SPOOLS}/cone-2 && rm -rf ${SPOOLS}/cone-3 && chown root:root ${SPOOLS}/cone-4/in`
    );
    await window.owner.restart();
    await window.connect();
    await when(
      [every(100)],
      async () => (await window.spools()) === before,
      'the spools put back after the restart'
    );
    return {
      before,
      broken: broken.status,
      untouched: [untouched, await window.ctimes()],
      answers: await window.answers(),
    };
  });
  assert.equal(seen.broken, 0);
  assert.equal(
    seen.before,
    [
      `${SPOOLS}/cone-2 cone-2:cone-2 700`,
      `${SPOOLS}/cone-3/out cone-3:cone-3 700`,
      `${SPOOLS}/cone-4/in cone-4:cone-4 700`,
      `${SPOOLS}/cone-5/out cone-5:cone-5 700`,
      '',
    ].join('\n')
  );
  assert.match(seen.untouched[0], /cone-5\/out /);
  assert.equal(
    seen.untouched[1],
    seen.untouched[0],
    'the spools in place were not chowned or chmodded again'
  );
  assert.deepEqual(seen.answers, {
    'cone-2': 'served',
    'cone-3': 'served',
    'cone-4': 'served',
    'cone-5': 'served',
  });
  assert.deepEqual(page.errors, []);
});

test('session and request folders belong to their user alone: the terminal’s, a cone’s and a scoop’s, also after a restart and whatever was at that place before', {
  timeout: 240000,
}, async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.init(`() => { window.SPOOLS = ${JSON.stringify(SPOOLS)}; }`);
  await page.goto('/');
  const bash = (command) => ({ tool: { name: 'bash', args: { command } } });
  const modes = "stat -c '%n %U %a'";
  const steps = [
    bash(
      `until [ -w ${SPOOLS}/scoop-ivy/in ]; do sleep 0.1; done; agent send parent "On it"; echo "sent $?"; ${modes} ${SPOOLS}/scoop-ivy/*`
    ),
    ...Array.from({ length: 6 }, () => ({ answer: 'Done.' })),
  ];
  await staged(page, 'the agent', (steps) => window.boot(steps), steps);
  const seen = await staged(
    page,
    'the folders',
    async (modes) => {
      const sessions = '/tmp/agent-sessions';
      const folders = `${SPOOLS} ${SPOOLS}/root ${SPOOLS}/root/in ${SPOOLS}/root/out ${sessions}`;
      const run = async (command, user) => {
        const { stdout, stderr } = await window.sh(command, user);
        return (stdout + stderr).trimEnd();
      };
      const ready = async (check, what) => when([every(100)], check, what);
      const asks = (name) => `agent --name ${name} --prompt "Look at the garden"; echo $?`;
      const out = {};
      await window.agent.createCone('second');
      out.scoop = await run('agent --async --name ivy --prompt "Look"; agent wait ivy', 'cone');
      await ready(() => !window.agent.busy('scoop:ivy'), 'the end of its turn');
      out.idle = await run('agent list; echo $?', 'scoop-ivy');
      out.asked = window.agent
        .messages('scoop:ivy')
        .flatMap(({ parts = [] }) => parts)
        .flatMap(({ tool }) => (tool ? [tool.output] : []));
      await ready(
        async () => (await run(`stat -c %U ${SPOOLS}/cone-2/out`)) === 'cone-2',
        'the second cone’s folder'
      );
      await run(
        `touch ${SPOOLS}/cone.down; mkdir /kept; echo kept > /kept/file; chmod 755 ${SPOOLS}/root ${SPOOLS}/root/*; rm -rf ${sessions}`
      );
      await run(`mkdir ${sessions}; ln -s /kept ${sessions}/cone`, 'cone-2');
      window.steps = window.steps.slice(1);
      const refused = [];
      window.busy = () => {
        const at = Date.now();
        refused.push(at);
        return at - refused[0] < 2500;
      };
      await window.owner.restart();
      await window.connect();
      await ready(
        async () => (await run(`stat -c %a ${SPOOLS}/root/out`)) === '700',
        'the folders after the restart'
      );
      out.folders = await run(`${modes} ${folders}`);
      out.done = [
        await run(asks('elm')),
        await run(asks('oak'), 'cone'),
        await run(asks('fir'), 'cone-2'),
        await run(
          'ln -s /kept ~/shared; agent ~/shared "" "Look at the garden"; echo $?',
          'cone-2'
        ),
      ];
      out.refused = refused.length > 2;
      out.sessions = await run(`cd ${sessions}; ${modes} *; head -qn 1 */*.md`);
      out.kept = await run(`${modes} /kept /kept/*`);
      await run(
        `cd ${SPOOLS}/cone-2/in; printf '%s\\0' slicc-agent/1 agent '' / 1 1 list > .tmp-a; mv .tmp-a a`,
        'cone-2'
      );
      await ready(async () => run(`cat ${SPOOLS}/cone-2/out/a.code`, 'cone-2'), 'the answer');
      out.answer = await run(`stat -c '%n %U' ${SPOOLS}/cone-2/out/*`);
      out.others = await run(
        `ls ${SPOOLS}/root ${SPOOLS}/cone ${sessions}/root ${sessions}/cone; echo x > ${sessions}/mine`,
        'cone-2'
      );
      return out;
    },
    modes
  );
  assert.match(seen.idle, /^ivy\t.*\tidle\n0$/);
  assert.match(seen.asked[0], /sent 0\n.*\/in scoop-ivy 700\n.*\/out scoop-ivy 700/);
  assert.equal(
    seen.folders,
    [
      `${SPOOLS} root 755`,
      `${SPOOLS}/root root 700`,
      `${SPOOLS}/root/in root 700`,
      `${SPOOLS}/root/out root 700`,
      '/tmp/agent-sessions root 755',
    ].join('\n')
  );
  assert.deepEqual(seen.done, ['Done.\n0', 'Done.\n0', 'Done.\n0', 'Done.\n0']);
  assert.ok(seen.refused);
  assert.equal(
    seen.sessions,
    'cone cone 700\ncone-2 cone-2 700\nroot root 700\n# agent\n# fir\n# oak\n# elm'
  );
  assert.equal(seen.kept, '/kept root 755\n/kept/file root 644');
  assert.match(seen.answer, /a\.code cone-2\n.*a\.out cone-2$/);
  assert.equal(seen.others.match(/Permission denied/g).length, 5);
  assert.deepEqual(page.errors, []);
});

test('the request folder of a user goes with the user, or at the next start if it was left behind; transcripts and the folders of everyone still there stay', {
  timeout: 240000,
}, async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.init(`() => { window.SPOOLS = ${JSON.stringify(SPOOLS)}; }`);
  await page.goto('/');
  const waits = (name) => ({
    tool: {
      name: 'bash',
      args: {
        command: `until [ -w ${SPOOLS}/scoop-${name}/in ]; do sleep 0.1; done; touch ~/here; until [ -e ~/go ]; do sleep 0.1; done`,
      },
    },
  });
  const done = { answer: 'Done.' };
  const steps = [waits('ivy'), done, waits('fern'), ...Array.from({ length: 6 }, () => done)];
  await staged(page, 'the agent', (steps) => window.boot(steps), steps);
  const seen = await staged(page, 'the folders', async () => {
    const sessions = '/tmp/agent-sessions';
    const run = async (command, user) => {
      const { stdout, stderr } = await window.sh(command, user);
      return (stdout + stderr).trimEnd();
    };
    const holds = async (command, what) =>
      when([every(100)], async () => (await window.sh(command)).status === 0, what);
    const out = { ended: [] };
    for (const [name, transcript] of [
      ['ivy', ''],
      ['fern', `; echo kept > ${sessions}/scoop-fern/old.md`],
    ]) {
      const ran = run(`agent --name ${name} --prompt "Look"; echo $?`, 'cone');
      await holds(`test -e /home/scoop-${name}/here`, `${name} at work`);
      await run(`mkdir ${sessions}/scoop-${name}${transcript}; touch /home/scoop-${name}/go`);
      out.ended.push(await ran);
      await holds(`test ! -e ${SPOOLS}/scoop-${name}`, `the end of ${name}’s folder`);
    }
    await holds(`test ! -e ${sessions}/scoop-ivy`, 'the end of ivy’s empty sessions folder');
    out.transcript = await run(`cat ${sessions}/scoop-fern/old.md`);
    await run('agent --async --name elm --prompt "Look"', 'cone');
    await holds(`test -d ${SPOOLS}/scoop-elm/out`, 'elm’s folder');
    await when([every(100)], () => !window.agent.busy('scoop:elm'), 'the end of elm’s turn');
    out.left = await run(`
      cd ${SPOOLS} && touch scoop-elm/mark root/mark cone/mark scoop-file &&
      mkdir -p /kept/in scoop-old/in cone-9 notes && echo kept > /kept/file &&
      echo old > scoop-old/in/request && chown -R scoop-elm:scoop-elm scoop-old &&
      ln -s /kept scoop-link && ln -s /nowhere cone-8`);
    await window.owner.restart();
    await window.connect();
    await holds(
      `cd ${SPOOLS} && for at in scoop-old cone-9 scoop-link cone-8; do [ ! -e $at ] && [ ! -L $at ] || exit 1; done`,
      'the end of the folders left behind'
    );
    out.stay = await run(`cd ${SPOOLS} && ls -d * */mark`);
    out.kept = await run('ls /kept; cat /kept/file');
    out.elm = await run('agent list > /dev/null; echo $?', 'scoop-elm');
    return out;
  });
  assert.deepEqual(seen.ended, ['Done.\n0', 'Done.\n0']);
  assert.equal(seen.transcript, 'kept');
  assert.equal(seen.left, '');
  assert.deepEqual(seen.stay.split('\n'), [
    'cone',
    'cone/mark',
    'notes',
    'root',
    'root/mark',
    'scoop-elm',
    'scoop-elm/mark',
    'scoop-file',
  ]);
  assert.equal(seen.kept, 'file\nin\nkept');
  assert.equal(seen.elm, '0');
  assert.deepEqual(page.errors, []);
});

test('a skill that can’t be read is reported if its home is there, and not if it belonged to a scoop that ended while SLICC was reading', {
  timeout: 240000,
}, async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const steps = [
    {
      tool: {
        name: 'bash',
        args: { command: 'echo here > ~/here; until [ -e ~/go ]; do sleep 0.1; done' },
      },
    },
    ...Array.from({ length: 8 }, () => ({ answer: 'Done.' })),
  ];
  const seen = await staged(
    page,
    'the skills of a scoop that ends',
    async (steps) => {
      const held = Promise.withResolvers();
      let holds = false;
      window.reads = async (user, path) => {
        if (path === '/home/cone-2/.agents/skills/shut/SKILL.md') return 'EIO';
        if (!holds || user !== 'scoop-ivy' || !path.endsWith('/SKILL.md')) return undefined;
        held.resolve(path);
        return new Promise(() => {});
      };
      await window.boot(steps);
      const skill = (home, name, description) =>
        window.sh(
          `mkdir -p ~/.agents/skills/${name}; printf -- '---\\nname: ${name}\\n${description}---\\nWork.' > ~/.agents/skills/${name}/SKILL.md`,
          home
        );
      const notices = () =>
        window.agent
          .messages('cone')
          .filter(({ role, channel }) => role === 'lick' && channel === 'fswatch')
          .map(({ title, text }) => [
            title.replace('Skill or prompt template problem: ', ''),
            text,
          ]);
      const reported = async (path) =>
        when([every(100)], () => notices().some(([title]) => title === path), path);
      const run = window.sh('agent --name ivy --prompt "Look"', 'cone');
      await when(
        [every(100)],
        async () => (await window.sh('cat /home/scoop-ivy/here')).stdout === 'here\n',
        'the scoop'
      );
      holds = true;
      await skill('cone', 'first', '');
      const out = { held: await held.promise };
      await window.sh('touch /home/scoop-ivy/go');
      out.ran = (await run).stdout;
      await reported('~/cone/.agents/skills/first/SKILL.md');
      await window.agent.createCone('second');
      await when(
        [every(100)],
        async () => (await window.sh('test -d /home/cone-2')).status === 0,
        'the second cone'
      );
      await skill('cone-2', 'shut', 'description: Shut.\\n');
      await skill('cone', 'second', '');
      await reported('~/cone/.agents/skills/second/SKILL.md');
      await reported('~/cone-2/.agents/skills/shut/SKILL.md');
      out.notices = notices().map(([title]) => title);
      return out;
    },
    steps
  );
  assert.match(seen.held, /^\/var\/lib\/slicc\/agent\/skills\//);
  assert.equal(seen.ran, 'Done.\n');
  assert.deepEqual(seen.notices.sort(), [
    '~/cone-2/.agents/skills/shut/SKILL.md',
    '~/cone/.agents/skills/first/SKILL.md',
    '~/cone/.agents/skills/second/SKILL.md',
  ]);
});

test('a skill read while it is being written is reported only for what is wrong with it once it is written', {
  timeout: 240000,
}, async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.goto('/');
  const steps = Array.from({ length: 6 }, () => ({ answer: 'Done.' }));
  const seen = await staged(
    page,
    'the skill being written',
    async (steps) => {
      const written = Promise.withResolvers();
      const half = Promise.withResolvers();
      const skill = '/home/cone/.agents/skills/half/SKILL.md';
      let empty = false;
      window.reads = async (user, path) => {
        if (user !== 'cone') return undefined;
        if (path === skill) empty = true;
        else if (empty && path.startsWith('/var/lib/slicc/agent/skills/')) {
          half.resolve();
          await written.promise;
        }
        return undefined;
      };
      await window.boot(steps);
      await window.sh(
        'mkdir -p ~/.agents/skills/half && : > ~/.agents/skills/half/SKILL.md',
        'cone'
      );
      await half.promise;
      await window.sh(
        "printf -- '---\\nname: half\\n---\\nWork.' > ~/.agents/skills/half/SKILL.md",
        'cone'
      );
      written.resolve();
      const notices = () =>
        window.agent
          .messages('cone')
          .filter(({ role, title }) => role === 'lick' && title.endsWith('/half/SKILL.md'))
          .map(({ text }) => text);
      await when(
        [every(100)],
        () => notices().includes('description is required'),
        'the message about the skill'
      );
      return notices();
    },
    steps
  );
  assert.deepEqual(seen, ['description is required']);
  assert.deepEqual(page.errors, []);
});

test('SLICC goes on trying to work as a user when it can’t write the sign for that user’s commands, and a command that waits is answered then', {
  timeout: 240000,
}, async (t) => {
  const page = await chrome.page(t);
  await page.init(helpers);
  await page.init(`() => { window.SPOOLS = ${JSON.stringify(SPOOLS)}; }`);
  await page.goto('/');
  await staged(page, 'the agent', () => window.boot());
  const seen = await staged(page, 'a user SLICC can’t work as', async () => {
    const sign = `${SPOOLS}/cone-2.down`;
    const told = () =>
      new Promise((resolve) => {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = ({ data }) =>
          resolve(data.filter((line) => line.includes('the commands of cone-2')).length);
        window.worker.postMessage({ logged: port2 }, [port2]);
      });
    await window.sh(`mkdir ${sign}`);
    let refused = true;
    window.busy = () => refused;
    await window.agent.createCone('second');
    await when([every(200)], async () => (await told()) === 1, 'the third failed try');
    const waiting = window.sh('agent list --cones', 'cone-2');
    refused = false;
    const { status, stdout, stderr } = await waiting;
    return {
      sign: (await window.sh(`stat -c %F ${sign}`)).stdout,
      answer: [status, stdout.includes('cone-2'), stderr],
      told: await told(),
    };
  });
  assert.deepEqual(seen, { sign: 'directory\n', answer: [0, true, ''], told: 1 });
  assert.deepEqual(page.errors, []);
});
