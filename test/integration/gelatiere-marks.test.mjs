import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const bash = (command) => ({ tool: { name: 'bash', args: { command } } });
const answer = (text) => ({ answer: text });
const idea = (id) => ({
  id,
  kind: 'use-case',
  title: id,
  body: `Try ${id}.`,
  prompt: `Do ${id}.`,
});
const skill = (id) => ({
  id,
  kind: 'skill',
  title: id,
  body: `Install ${id}.`,
  skill: id,
  repo: 'example/skills',
});
const suggest = (item) =>
  `echo '${JSON.stringify([item])}' > ~/${item.id}.json; gelatiere suggest ~/${item.id}.json`;
const later = (id) => `(sleep 3; gelatiere deliver) > ~/${id}.out 2>&1 &`;

const UPSKILL = `#!/bin/bash
cat /proc/self/status > "/tmp/installer-$3"
mkdir -p "$5/$3"
printf -- '---\\nname: %s\\ndescription: Picked\\n---\\n' "$3" > "$5/$3/SKILL.md"
`;

async function boot(page, steps) {
  await page.goto('/');
  await staged(
    page,
    'the gelatiere agent with kernel users',
    async (steps) => {
      const { agentSource, bootKernel, leftover } = await import('/kernel.js');
      await import('/dist-test/page.js');
      const { attachKernel } = await import(
        '/node_modules/@ai-ecoverse/slicc-kernel/dist/index.js'
      );
      const kernel = await bootKernel({}, { users: 'enforce' });
      const query = new URLSearchParams(steps.map((step) => ['step', JSON.stringify(step)]));
      const owner = await startTracked({
        worker: () => new Worker(`/dist-test/main-worker.js?${query}`, { type: 'module' }),
        kernel: agentSource(kernel),
      });
      const until = (check, what) => when([changed, every(100)], check, what);
      const local = await owner.connect();
      const model = createAgentModel(local);
      await model.agent.ready();
      const client = await attachKernel(await kernel.connect());
      const r = { until, local, model };
      r.root = (command) => kernel.run(['bash', '-c', command], {});
      r.entries = () => local.views.value?.cone?.entries ?? [];
      r.said = (text) =>
        until(
          () =>
            r
              .entries()
              .some(
                (entry) =>
                  entry.kind === 'pi.assistant' &&
                  entry.model?.[0]?.content?.some((block) => block.text === text)
              ),
          text
        );
      r.review = async (decision) => {
        const item = await until(
          () => local.approvals.value.find(({ state }) => state === 'pending'),
          'a call to review'
        );
        await model.approvals.decide(item.id, decision);
        return [item.kind, item.requester.name, item.detail.summary.slice(0, 40)];
      };
      r.guest = async (text) => {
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
        r.anna = track(await connectGuest(port));
        await r.anna.control.send(
          { text, whenBusy: 'followUp', requestId: null },
          BACKGROUND_CONTEXT
        );
      };
      r.left = (command) => leftover(kernel, command);
      r.send = (text) => model.agent.send(model.agent.active(), text);
      r.quiet = async () => {
        await until(
          async () =>
            !(await client.ps()).some((row) =>
              row.tags?.some((tag) => tag.startsWith('slicc-taint:'))
            ),
          "the guest's programs to end"
        );
        await new Promise((resolve) => setTimeout(resolve, 4000));
      };
      r.close = async () => {
        await client.close();
        await r.anna.close();
        await local.close();
        await owner.release();
      };
      globalThis.r = r;
    },
    steps
  );
}

test("a suggestion from a program with a guest's mark keeps the guest's marks when it is delivered and when the owner tries it, so the cone's tool calls about it are reviewed, while the cone's own suggestion works as before", async (t) => {
  const page = await chrome.page(t);
  await boot(page, [
    bash('sleep 3'),
    answer('Guest done.'),
    bash('touch /tmp/after-delivery'),
    answer('Delivery done.'),
    bash('touch /tmp/after-try'),
    answer('Try done.'),
    bash(`${suggest(idea('own'))}; gelatiere list; ${later('own')}`),
    answer('Own done.'),
    bash('touch /tmp/after-own'),
    answer('Own delivery done.'),
  ]);
  const seen = await staged(
    page,
    "a guest's suggestion",
    async (left) => {
      const { until, local, model, root, entries, said, review, guest, send, quiet, close } =
        globalThis.r;
      await guest('Suggest something.');
      await review('once');
      await globalThis.r.left(left);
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
      await quiet();
      await send('Suggest something of your own.');
      await said('Own done.');
      const results = entries().filter(({ kind }) => kind === 'pi.tool-result');
      const text = results
        .at(-1)
        .model[0].content.map((block) => block.text ?? '')
        .join('');
      out.listed = /^own\t.*$/m.exec(text)?.[0];
      await said('Own delivery done.');
      const store = await root('cat /var/lib/slicc/agent/shared/.gelatiere/suggestions.json');
      out.stored = JSON.parse(store.stdout).map(({ id, taints }) => [id, taints ?? null]);
      const made = async (name) => (await root(`test -e /tmp/after-${name}`)).status === 0;
      out.made = [await made('delivery'), await made('try'), await made('own')];
      out.reviews = local.approvals.value.length;
      await close();
      return out;
    },
    `${suggest(idea('guests'))}; ${later('guests')}`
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

test("a skill suggested by a program with a guest's mark is installed by a program with the guest's marks, also when the cone's own run installs it, while the cone's own suggestion is installed without them", async (t) => {
  const page = await chrome.page(t);
  await boot(page, [
    bash('sleep 3'),
    answer('Guest done.'),
    bash('gelatiere list; gelatiere install guests'),
    answer('Installed.'),
    bash(`${suggest(skill('own'))}; gelatiere install own`),
    answer('Own installed.'),
  ]);
  const seen = await staged(
    page,
    'the installer',
    async ({ upskill, left }) => {
      const { root, entries, said, review, guest, send, quiet, close } = globalThis.r;
      await root(
        `cat > /usr/local/bin/upskill <<'EOF'\n${upskill}\nEOF\nchmod 755 /usr/local/bin/upskill`
      );
      await guest('Suggest a skill.');
      await review('once');
      await (await globalThis.r.left(left)).exited;
      await said('Guest done.');
      await quiet();
      await send('Install it.');
      await said('Installed.');
      await quiet();
      await send('Suggest and install one of your own.');
      await said('Own installed.');
      const tags = async (name) =>
        (await root(`cat /tmp/installer-${name}`)).stdout
          .split('\n')
          .filter((line) => line.startsWith('Tag:\tslicc-taint:')).length;
      const out = {
        guests: await tags('guests'),
        own: await tags('own'),
        results: entries()
          .filter(({ kind }) => kind === 'pi.tool-result')
          .slice(1)
          .map((entry) => entry.model[0].content[0].text.trim().split('\n')),
      };
      await close();
      return out;
    },
    { upskill: UPSKILL, left: suggest(skill('guests')) }
  );
  assert.equal(seen.guests, 1);
  assert.equal(seen.own, 0);
  assert.equal(seen.results[0][0], "guests\tskill\topen\tguests (from a guest's run)");
  assert.match(seen.results[0].at(-1), /^installed guests in \/home\/cone\/\.pi\/agent\/skills/);
  assert.match(seen.results[1].at(-1), /^installed own in /);
});
