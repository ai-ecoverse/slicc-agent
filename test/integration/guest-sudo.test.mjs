import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const bash = (command) => ({ tool: { name: 'bash', args: { command } } });
const answer = (text) => ({ answer: text });
const ASKER = "A guest's run on sliccy (Anna)";

async function boot(page, { steps, tools = 'off', judge = false }) {
  await page.goto('/');
  await staged(
    page,
    'the guest-sudo agent',
    async ({ steps, tools, judge }) => {
      await import('/dist-test/page.js');
      const { bootKernel } = await import('/kernel.js');
      const held = { replies: [] };
      const kernel = await bootKernel(
        {},
        {
          users: 'enforce',
          approve: (req, options) => {
            const reply = held.late ? held.late(req) : held.owner.approve(req, options);
            void reply.then((given) => held.replies.push(given));
            return reply;
          },
        }
      );
      await kernel.users.add({ name: 'cone', groups: ['sudo'] });
      if (judge)
        await kernel.run(
          [
            'bash',
            '-c',
            `mkdir -p /root/.pi/agent && echo '${JSON.stringify({ approvals: { judgeModel: 'judge/j-1' } })}' > /root/.pi/agent/settings.json`,
          ],
          {}
        );
      const query = new URLSearchParams([
        ['scoop-say', ''],
        ...(judge ? [['judge', '']] : []),
        ...steps.map((each) => ['step', JSON.stringify(each)]),
      ]);
      let worker;
      const owner = await startTracked({
        worker: () => {
          worker = new Worker(`/dist-test/main-worker.js?${query}`, { type: 'module' });
          return worker;
        },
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
      held.owner = owner;
      const until = (check, what) => when([changed, every(100)], check, what);
      const local = await owner.connect();
      const model = createAgentModel(local);
      await model.agent.ready();
      const { error } = await local.control.approvalPolicySet(
        {
          guests: { allowedToolGates: ['user', 'agent', 'scoop', 'off'] },
          ...(judge ? { sudo: { approver: 'agent' } } : {}),
        },
        BACKGROUND_CONTEXT
      );
      if (error) throw new Error(error);
      if (judge)
        worker.postMessage({
          judgeTable: {
            owner: {
              ...Object.fromEntries(
                ['write', 'delete', 'permissions', 'code', 'send', 'secrets', 'services'].map(
                  (name) => [name, 0.05]
                )
              ),
              read: 0.97,
            },
            '/usr/bin/ls /root': { actions: { changes: 0.02 } },
          },
        });
      const r = { kernel, owner, held, until, local, model };
      r.root = (command) => kernel.run(['bash', '-c', command], {});
      r.items = (kind = 'sudo') => local.approvals.value.filter((item) => item.kind === kind);
      r.item = (id) => local.approvals.value.find((item) => item.id === id);
      r.waiting = (kind = 'sudo') =>
        until(
          () => r.items(kind).find((item) => item.state === 'pending'),
          `a waiting ${kind} request`
        );
      r.said = (text) =>
        until(
          () =>
            (local.views.value?.cone?.entries ?? []).some(
              (entry) =>
                entry.kind === 'pi.assistant' &&
                entry.model?.[0]?.content?.some((block) => block.text === text)
            ),
          text
        );
      r.guest = async (text) => {
        await local.control.guestOpen(
          {
            id: 'seat-1',
            label: 'Anna',
            agentId: 'cone',
            expiresAt: null,
            gates: { messages: 'off', tools },
          },
          BACKGROUND_CONTEXT
        );
        const port = await owner.port({ guest: { id: 'seat-1', label: 'Anna' } });
        const guest = track(await connectGuest(port));
        await guest.control.send(
          { text, whenBusy: 'followUp', requestId: null },
          BACKGROUND_CONTEXT
        );
        return guest;
      };
      r.close = async () => {
        await local.close();
        await owner.release();
      };
      globalThis.r = r;
    },
    { steps, tools, judge }
  );
}

test("a sudo from a guest's run names the guest on the owner's page, a linked device and slicc-cli, and waits for a person without the judge, Always or a timestamp, while the cone's own is judged", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    judge: true,
    steps: [
      bash('sudo ls /root; sudo -v 2> /tmp/validated; sudo ls /root; true'),
      answer('Guest done.'),
      bash('sudo ls /root'),
      answer('Owner done.'),
    ],
  });
  const seen = await staged(page, "a guest's sudo", async () => {
    const { owner, held, local, model, root, items, item, waiting, said, guest } = globalThis.r;
    const phone = track(await connectAgent(await owner.port({ pages: false, device: 'phone-1' })));
    const theirs = createAgentModel(phone);
    const anna = await guest('Please list it.');
    const first = await waiting();
    await new Promise((resolve) => setTimeout(resolve, 500));
    const { requester, tier, judging, verdict } = item(first.id);
    const shownBy = async (made) => {
      const shown = await globalThis.r.until(
        () => made.approvals.list().find((approval) => approval.id === first.id),
        'the request on a device'
      );
      return [shown.requester.name, shown.always, shown.stoppable];
    };
    const [linked] = (await remoteControl(local, { device: 'node-7' }).approvals()).approvals;
    const out = {
      requester,
      tier,
      judging: judging ?? false,
      verdict: verdict ?? null,
      page: await shownBy(model),
      phone: await shownBy(theirs),
      cli: [linked.agentName, linked.requester.name, linked.always],
      always: await model.approvals.decide(first.id, 'always').catch((error) => error.message),
    };
    await theirs.approvals.decide(first.id, 'once');
    const second = await waiting();
    out.again = second.id !== first.id;
    await model.approvals.decide(second.id, 'deny');
    await said('Guest done.');
    out.replies = [...held.replies];
    out.validated = (await root('cat /tmp/validated')).stdout.trim();
    await model.agent.send(model.agent.active(), 'List it yourself.');
    await said('Owner done.');
    const own = items().at(-1);
    out.own = [own.requester.name, own.decidedBy];
    await anna.close();
    await phone.close();
    await globalThis.r.close();
    return out;
  });
  assert.deepEqual(seen, {
    requester: { kind: 'agent', name: ASKER, guests: ['seat-1'], agentId: 'cone' },
    tier: 'user',
    judging: false,
    verdict: null,
    page: [ASKER, false, true],
    phone: [ASKER, false, true],
    cli: [ASKER, ASKER, false],
    always: "Always isn't offered for this request.",
    again: true,
    replies: [
      'once',
      { answer: 'deny', message: "sudo: a guest's run can't start a timestamp" },
      'deny',
    ],
    validated: "sudo: a guest's run can't start a timestamp",
    own: ['sliccy', 'judge'],
  });
});

test("deny and stop on a guest's sudo ends the guest's run", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    steps: [bash('while true; do sudo ls /root; echo x >> /tmp/loop; done'), answer('Next.')],
  });
  const seen = await staged(page, "stopping a guest's sudo", async () => {
    const { until, local, model, root, item, waiting, said, guest } = globalThis.r;
    const anna = await guest('Loop.');
    const asked = await waiting();
    await model.approvals.decide(asked.id, 'stop');
    await until(() => !local.views.value.cone.docs?.['pi.live']?.run, 'the run to end');
    const { state, reason } = item(asked.id);
    const looping = (await root('ps -e -o args')).stdout.includes('while true');
    await model.agent.send(model.agent.active(), 'Are you there?');
    await said('Next.');
    await anna.close();
    await globalThis.r.close();
    return { state, reason, looping };
  });
  assert.deepEqual(seen, { state: 'rejected', reason: 'stopped', looping: false });
});

test("when a guest's seat ends, its waiting sudo is withdrawn, and what its run left behind can't ask for sudo any more", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    steps: [
      bash(
        '(while [ ! -e /tmp/go ]; do sleep 0.2; done; sudo ls /root; echo $? > /tmp/late) > /dev/null 2>&1 & sudo ls /root; echo $? > /tmp/first'
      ),
      answer('Guest done.'),
    ],
  });
  const seen = await staged(page, "the end of a guest's seat", async () => {
    const { until, local, root, items, item, waiting, guest } = globalThis.r;
    const anna = await guest('Please list it.');
    const asked = await waiting();
    const read = (path) =>
      until(async () => (await root(`cat ${path} 2>/dev/null`)).stdout.trim(), path);
    await local.control.guestRevoke('seat-1', BACKGROUND_CONTEXT);
    const { state, reason } = item(asked.id);
    const first = await read('/tmp/first');
    await root('touch /tmp/go; chmod 644 /tmp/go');
    const late = await read('/tmp/late');
    const left = items().find((entry) => entry.id !== asked.id);
    await anna.close().catch(() => undefined);
    await globalThis.r.close();
    return { waited: [state, reason, first], left: [left.state, left.reason, late] };
  });
  assert.deepEqual(seen, {
    waited: ['withdrawn', 'revoked', '1'],
    left: ['withdrawn', 'revoked', '1'],
  });
});

test("a guest's timed-out sudo can still run with Run now, and the cone's run about its result has its tool calls reviewed as the guest's", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    tools: 'user',
    steps: [
      bash('sudo ls /'),
      answer('Timed out.'),
      bash('touch /tmp/after'),
      answer('Told.'),
      answer('Told again.'),
    ],
  });
  const seen = await staged(page, "a guest's late sudo", async () => {
    const { until, held, owner, local, model, root, items, waiting, said, guest } = globalThis.r;
    held.late = (req) => {
      const stop = new AbortController();
      setTimeout(() => stop.abort('expired'), 1200);
      return owner.approve({ ...req, expiresAt: Date.now() + 1500 }, { signal: stop.signal });
    };
    const anna = await guest('Please list it.');
    await model.approvals.decide((await waiting('guest-tool')).id, 'once');
    await said('Timed out.');
    const { id } = await until(
      () => items().find((item) => item.state === 'unanswered'),
      'the timeout'
    );
    const record = () => model.approvals.history().find((entry) => entry.approval.id === id);
    await until(() => record()?.runnable === true, 'Run now');
    await model.approvals.run(id);
    const call = await waiting('guest-tool');
    const out = {
      asker: record().approval.requester.name,
      call: [call.requester.name, call.detail.summary],
      ran: (await root('test -e /tmp/after')).status === 0,
    };
    await model.approvals.decide(call.id, 'deny');
    await said('Told.');
    await anna.close();
    await globalThis.r.close();
    return out;
  });
  assert.deepEqual(seen, {
    asker: ASKER,
    call: ['Anna', 'touch /tmp/after'],
    ran: false,
  });
});
