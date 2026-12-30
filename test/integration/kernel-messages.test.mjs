import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const call = (command) => ({ name: 'bash', args: { command } });
const bash = (command) => ({ tool: call(command) });
const answer = (text) => ({ answer: text });

const ERROR = 'failed to import "/store/fa" to "/root/shop/isNaN.d.ts": I/O error (os error 29)';
const said = `echo '${ERROR}' >&2`;
const HINT = /\[info\] .*run `sudo cat \/proc\/sys\/kernel\/slicc_messages`, and tell the user/;

test("a failed command that ends in an I/O error tells the model once where the kernel keeps the reason, but not a command that succeeds, an older line of a log, or a guest's run", async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const steps = [
    bash(said),
    bash(`${said}; seq 20; exit 1`),
    { tools: [call(`${said}; exit 1`), call(`${said}; exit 1`)] },
    bash(`${said}; exit 1`),
    answer('First done.'),
    bash("echo 'fatal: write error: No space left on device' >&2; exit 128"),
    answer('Second done.'),
    bash(`${said}; exit 1`),
    answer('Guest done.'),
  ];
  const results = await staged(
    page,
    'commands with I/O errors',
    async (steps) => {
      await import('/dist-test/page.js');
      const { agentSource, bootKernel } = await import('/kernel.js');
      const kernel = await bootKernel({}, { users: 'enforce' });
      await kernel.users.add({ name: 'cone', groups: ['sudo'] });
      const query = new URLSearchParams(steps.map((step) => ['step', JSON.stringify(step)]));
      const owner = await startTracked({
        worker: () => new Worker(`/dist-test/main-worker.js?${query}`, { type: 'module' }),
        kernel: agentSource(kernel),
      });
      const local = await owner.connect();
      const entries = () => local.views.value?.cone?.entries ?? [];
      const answered = (text) =>
        when(
          [changed, every(100)],
          () =>
            entries().some(
              (entry) =>
                entry.kind === 'pi.assistant' &&
                entry.model?.[0]?.content?.some((block) => block.text === text)
            ),
          text
        );
      const message = (text) => ({ text, whenBusy: 'followUp', requestId: null });
      const ask = (text) =>
        local.control.send({ ...message(text), agentId: 'cone' }, BACKGROUND_CONTEXT);
      await ask('Install it.');
      await answered('First done.');
      await ask('Again.');
      await answered('Second done.');
      const { error: refused } = await local.control.approvalPolicySet(
        { guests: { allowedToolGates: ['user', 'agent', 'scoop', 'off'] } },
        BACKGROUND_CONTEXT
      );
      if (refused) throw new Error(refused);
      const { error } = await local.control.guestOpen(
        {
          id: 'seat-1',
          label: 'Anna',
          agentId: 'cone',
          expiresAt: null,
          gates: { messages: 'off', tools: 'off' },
        },
        BACKGROUND_CONTEXT
      );
      if (error) throw new Error(error);
      const port = await owner.port({ guest: { id: 'seat-1', label: 'Anna' } });
      const guest = track(await connectGuest(port));
      await guest.control.send(message('Install it for me.'), BACKGROUND_CONTEXT);
      await answered('Guest done.');
      const results = entries()
        .filter((entry) => entry.kind === 'pi.tool-result')
        .map((entry) => entry.model[0].content.map(({ text }) => text).join('\n'));
      await local.close();
      await owner.release();
      return results;
    },
    steps
  );
  const [fine, older, one, other, again, next, guests] = results;
  assert.equal(results.length, 7, JSON.stringify(results));
  for (const result of [fine, older, one, other, again, guests]) assert.ok(result.includes(ERROR));
  assert.match(guests, /Command exited with code 1/);
  for (const result of [fine, older, again, guests]) assert.doesNotMatch(result, HINT);
  assert.equal([one, other].filter((result) => HINT.test(result)).length, 1);
  assert.match(next, HINT);
});
