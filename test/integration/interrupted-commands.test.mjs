import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const bash = (command, id) => ({ tool: { name: 'bash', args: { command }, id } });
const script = (code) => ({ tool: { name: 'codemode', args: { code } } });
const answer = (text) => ({ answer: text });

async function boot(t, first) {
  const page = await chrome.page(t);
  await page.goto('/');
  await staged(
    page,
    'the first agent',
    async (first) => {
      const { bootKernel } = await import('/kernel.js');
      await import('/dist-test/page.js');
      const { attachKernel } = await import(
        '/node_modules/@ai-ecoverse/slicc-kernel/dist/index.js'
      );
      const kernel = await bootKernel(
        {},
        { users: 'enforce', worker: new URL('/stalled-ps-kernel-worker.js', location.href) }
      );
      const client = await attachKernel(await kernel.connect());
      const persist = `/.slicc/interrupted-${Date.now()}`;
      const r = {};
      r.until = (check, what) => when([changed, every(100)], check, what);
      r.start = async (steps) => {
        r.owner = await startTracked({
          worker: () =>
            new Worker(
              `/dist-test/main-worker.js?${new URLSearchParams([
                ['persist', persist],
                ...steps.map((step) => ['step', JSON.stringify(step)]),
              ])}`,
              { type: 'module' }
            ),
          kernel: {
            connect: (options) =>
              kernel.connect(
                options?.user
                  ? {
                      user: options.user,
                      tag: JSON.stringify({ kind: 'agent', agentId: options.agentId }),
                    }
                  : undefined
              ),
            users: kernel.users,
            groups: kernel.groups,
          },
        });
        r.local = await r.owner.connect();
      };
      r.stop = async () => {
        await r.local.close();
        await r.owner.release();
      };
      r.run = async (command) => {
        const tag = JSON.stringify({ kind: 'user', where: 'terminal:1' });
        const ran = await kernel.run(['bash', '-c', command], { user: 'cone', tag });
        return (ran.stdout + ran.stderr).trim();
      };
      r.programs = async () =>
        (await client.ps())
          .filter(({ state, argv }) => state !== 'Z' && /^sleep /.test((argv ?? []).join(' ')))
          .map(({ pid, argv }) => `${argv.join(' ')} (pid ${pid})`);
      r.runs = (program) =>
        r.until(
          async () => (await r.programs()).some((line) => line.startsWith(`${program} `)),
          `${program} to run`
        );
      r.ask = () =>
        r.local.control.send(
          { text: 'Go.', whenBusy: 'followUp', requestId: null, agentId: 'cone' },
          BACKGROUND_CONTEXT
        );
      r.answered = (text) =>
        r.until(
          () =>
            (r.local.views.value?.cone?.entries ?? []).some(
              (entry) =>
                entry.kind === 'pi.assistant' &&
                entry.model?.[0]?.content?.some((block) => block.text === text)
            ),
          text
        );
      r.results = () =>
        r.local.views.value.cone.entries
          .filter((entry) => entry.kind === 'pi.tool-result')
          .map((entry) => entry.model[0].content.map(({ text }) => text).join(''));
      await r.start(first);
      globalThis.r = r;
    },
    first
  );
  return page;
}

const told = (text) => `<harness>\n[error] ${text}\n</harness>`;
const COMMAND = 'The agent restarted while this command ran, so its result is lost.';
const SCRIPT = 'The agent restarted while this script ran, so the script stopped partway.';

test('after a restart the model reads which programs of its command are still running, also with a call id used before, and the command it is given stops them', async (t) => {
  const page = await boot(t, [
    bash('sleep 601 > /dev/null 2>&1 &', 'call_0'),
    bash('sleep 611 & (sleep 622; echo never)', 'call_0'),
  ]);
  const seen = await staged(page, 'a restart during a command', async () => {
    const { ask, runs, programs, stop, start, answered, results, run, until } = globalThis.r;
    await ask();
    await runs('sleep 611');
    await runs('sleep 622');
    await stop();
    await start([{ answer: 'After.' }]);
    await answered('After.');
    const out = { programs: await programs(), result: results().at(-1) };
    await run(/`(kill [\d ]+)`/.exec(out.result)?.[1] ?? 'true');
    await until(
      async () => (await programs()).every((line) => line.startsWith('sleep 601 ')),
      'only sleep 601 to be left'
    );
    out.left = await programs();
    await globalThis.r.stop();
    return out;
  });
  const pidOf = (program) =>
    seen.programs.find((line) => line.startsWith(program)).match(/pid (\d+)/)[1];
  assert.equal(seen.programs.length, 3);
  const list = /still running: (.*?)\. Don't start the command again while they run\./.exec(
    seen.result
  )?.[1];
  assert.ok(seen.result.startsWith(`<harness>\n[error] ${COMMAND} These programs it started are`));
  assert.ok(list?.includes(`sleep (pid ${pidOf('sleep 611')})`), seen.result);
  assert.ok(list.includes(`sleep (pid ${pidOf('sleep 622')})`), seen.result);
  assert.ok(!list.includes(pidOf('sleep 601')), 'an earlier call with the same id is left out');
  assert.deepEqual(seen.left, [`sleep 601 (pid ${pidOf('sleep 601')})`]);
});

test('of a command that ended while the agent was away, no program is found running any more', async (t) => {
  const page = await boot(t, [bash('sleep 3; echo done > /tmp/done')]);
  const seen = await staged(page, 'a command ends without the agent', async () => {
    const { ask, runs, programs, stop, start, answered, results, run, until } = globalThis.r;
    await ask();
    await runs('sleep 3');
    await stop();
    await until(async () => (await run('cat /tmp/done')) === 'done', 'the command to end');
    await start([{ answer: 'After.' }]);
    await answered('After.');
    const out = { programs: await programs(), results: results() };
    await globalThis.r.stop();
    return out;
  });
  assert.deepEqual(seen.programs, []);
  assert.deepEqual(seen.results, [
    told(
      `${COMMAND} SLICC finds none of its programs running any more: it may have finished or stopped partway.`
    ),
  ]);
});

test('when the process table cannot be read, the model reads that it is not known whether the command still runs', async (t) => {
  const page = await boot(t, [bash('sleep 633')]);
  const seen = await staged(page, 'a restart without a process table', async () => {
    const { ask, runs, stop, start, answered, results } = globalThis.r;
    await ask();
    await runs('sleep 633');
    await stop();
    const stall = new BroadcastChannel('stalled-ps');
    const stalled = new Promise((resolve) => stall.addEventListener('message', resolve));
    stall.postMessage('stall');
    await stalled;
    await start([{ answer: 'After.' }]);
    await answered('After.');
    const out = results();
    await globalThis.r.stop();
    return out;
  });
  assert.deepEqual(seen, [
    told(
      `${COMMAND} SLICC can't tell whether it is still running: check with \`ps\` before you start it again.`
    ),
  ]);
});

const interruptedScript = async (t, code, program, over) => {
  const page = await boot(t, [script(code)]);
  return staged(
    page,
    'a restart during a script',
    async (program, over) => {
      const { ask, runs, programs, stop, start, answered, results, until } = globalThis.r;
      await ask();
      await runs(program);
      await stop();
      if (over) await until(async () => !(await programs()).length, 'its command to end');
      await start([{ answer: 'After.' }]);
      await answered('After.');
      const out = { programs: await programs(), result: results()[0] };
      await globalThis.r.stop();
      return out;
    },
    program,
    over
  );
};

test("after a restart during a script, the model reads which programs of the script's commands are still running", async (t) => {
  const code = "await tools.bash({ command: 'sleep 644; echo never' })";
  const { programs, result } = await interruptedScript(t, code, 'sleep 644', false);
  const [, pid] = /pid (\d+)/.exec(programs[0]);
  assert.ok(
    result.startsWith(`<harness>\n[error] ${SCRIPT} These programs it started are`),
    result
  );
  assert.ok(result.includes(`sleep (pid ${pid})`), result);
  assert.ok(result.includes("Don't run the script again while they run."), result);
});

test('of a script whose command ended while the agent was away, no command is found running any more', async (t) => {
  const seen = await interruptedScript(
    t,
    "await tools.bash({ command: 'sleep 3' })",
    'sleep 3',
    true
  );
  assert.equal(seen.result, told(`${SCRIPT} SLICC finds none of its commands running any more.`));
});
