import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const bash = (command) => ({ tool: { name: 'bash', args: { command } } });
const answer = (text) => ({ answer: text });
const idea = (id, prompt) =>
  JSON.stringify([{ id, kind: 'use-case', title: id, body: `Try ${id}.`, prompt }]);
const suggest = (id) =>
  `echo '${idea(id, `Do ${id}.`)}' > ~/${id}.json; gelatiere suggest ~/${id}.json`;
const later = (id) => `(sleep 3; gelatiere deliver) > ~/${id}.out 2>&1 &`;

test("a suggestion from a guest's run keeps the guest's marks when it is delivered and when the owner tries it, so the cone's tool calls about it are reviewed, while the cone's own suggestion works as before", async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const steps = [
    bash(`${suggest('guests')}; ${later('guests')}`),
    answer('Guest done.'),
    bash('touch /tmp/after-delivery'),
    answer('Delivery done.'),
    bash('touch /tmp/after-try'),
    answer('Try done.'),
    bash(`${suggest('own')}; gelatiere list; gelatiere list --json; ${later('own')}`),
    answer('Own done.'),
    bash('touch /tmp/after-own'),
    answer('Own delivery done.'),
  ];
  const seen = await staged(
    page,
    "a guest's suggestion",
    async (steps) => {
      const { bootKernel } = await import('/kernel.js');
      await import('/dist-test/page.js');
      const kernel = await bootKernel({}, { users: 'enforce' });
      const query = new URLSearchParams(steps.map((step) => ['step', JSON.stringify(step)]));
      const owner = await startTracked({
        worker: () => new Worker(`/dist-test/main-worker.js?${query}`, { type: 'module' }),
        kernel: {
          connect: (options) => kernel.connect(options?.user ? { user: options.user } : undefined),
          users: kernel.users,
          groups: kernel.groups,
        },
      });
      const until = (check, what) => when([changed, every(100)], check, what);
      const local = await owner.connect();
      const model = createAgentModel(local);
      await model.agent.ready();
      const entries = () => local.views.value?.cone?.entries ?? [];
      const said = (text) =>
        until(
          () =>
            entries().some(
              (entry) =>
                entry.kind === 'pi.assistant' &&
                entry.model?.[0]?.content?.some((block) => block.text === text)
            ),
          text
        );
      const review = async (decision) => {
        const item = await until(
          () => local.approvals.value.find(({ state }) => state === 'pending'),
          'a call to review'
        );
        await model.approvals.decide(item.id, decision);
        return [item.kind, item.requester.name, item.detail.summary.slice(0, 40)];
      };
      const made = async (path) => (await kernel.run(['test', '-e', path], {})).status === 0;
      await local.control.guestOpen(
        {
          id: 'seat-1',
          label: 'Anna',
          agentId: 'cone',
          expiresAt: null,
          gates: { messages: 'off', tools: 'user' },
        },
        BACKGROUND_CONTEXT
      );
      const port = await owner.port({ guest: { id: 'seat-1', label: 'Anna' } });
      const guest = track(await connectGuest(port));
      await guest.control.send(
        { text: 'Suggest something.', whenBusy: 'followUp', requestId: null },
        BACKGROUND_CONTEXT
      );
      await review('once');
      await said('Guest done.');
      const out = { delivery: await review('deny') };
      await said('Delivery done.');
      await until(
        () => model.sprinkles.list().some(({ id }) => id === 'suggestions'),
        'the suggestions'
      );
      model.sprinkles.send('suggestions', { action: 'gelatiere-try', data: { id: 'guests' } });
      out.tried = await review('deny');
      await said('Try done.');
      const { attachKernel } = await import(
        '/node_modules/@ai-ecoverse/slicc-kernel/dist/index.js'
      );
      const root = await attachKernel(await kernel.connect());
      await until(
        async () =>
          !(await root.ps()).some((row) => row.tags?.some((tag) => tag.startsWith('slicc-taint:'))),
        "the guest's job to end"
      );
      await new Promise((resolve) => setTimeout(resolve, 4000));
      await model.agent.send(model.agent.active(), 'Suggest something of your own.');
      await said('Own done.');
      const results = entries().filter(({ kind }) => kind === 'pi.tool-result');
      const text = results
        .at(-1)
        .model[0].content.map((block) => block.text ?? '')
        .join('');
      out.listed = /^own\t.*$/m.exec(text)?.[0];
      await said('Own delivery done.');
      const all = JSON.parse(
        (await kernel.run(['cat', '/var/lib/slicc/agent/shared/.gelatiere/suggestions.json'], {}))
          .stdout
      );
      out.stored = all.map(({ id, taints }) => [id, taints ?? null]);
      out.made = [
        await made('/tmp/after-delivery'),
        await made('/tmp/after-try'),
        await made('/tmp/after-own'),
      ];
      out.reviews = local.approvals.value.length;
      await root.close();
      await guest.close();
      await local.close();
      await owner.release();
      return out;
    },
    steps
  );
  assert.deepEqual(seen, {
    delivery: ['guest-tool', 'Anna', 'touch /tmp/after-delivery'],
    tried: ['guest-tool', 'Anna', 'touch /tmp/after-try'],
    listed: 'own\tuse-case\topen\town',
    stored: [
      ['guests', [{ seat: 'seat-1', tier: 'user' }]],
      ['own', null],
    ],
    made: [false, false, true],
    reviews: 3,
  });
});
