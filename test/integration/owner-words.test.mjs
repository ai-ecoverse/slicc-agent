import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const VETO = "The owner's words may rule this out.";
const OWNER_CUT = "the owner's words are too long for the judge to read whole";
const POLICY_SECRET =
  "the approvals policy looks like it holds a secret, so a chat model can't be shown it";
const PAST_WINDOW =
  "the request and the owner's words are too long for the judge's model to read whole";
const MESSAGE = 16_000;
const POLICY = 16_000;

const long = (length, end = '') =>
  `${'Notes. '.repeat(length)}`.slice(0, length - end.length) + end;

async function boot(page, { model = 'judge/j-1', answers = 10 } = {}) {
  await page.goto('/');
  await staged(
    page,
    'the owner-words agent',
    async ({ model, answers }) => {
      const write = async (path, text) => {
        const parts = path.split('/').filter(Boolean);
        const name = parts.pop();
        let dir = await navigator.storage.getDirectory();
        for (const part of parts) dir = await dir.getDirectoryHandle(part, { create: true });
        const writable = await (await dir.getFileHandle(name, { create: true })).createWritable();
        await writable.write(text);
        await writable.close();
      };
      await write(
        '/home/.pi/agent/settings.json',
        JSON.stringify({ approvals: { judgeModel: model } })
      );
      const { bootKernel } = await import('/kernel.js');
      await import('/dist-test/page.js');
      const kernel = await bootKernel();
      const query = new URLSearchParams([
        ['judge', ''],
        ...Array.from({ length: answers }, () => ['answer', 'Noted.']),
      ]);
      let worker;
      const owner = await startTracked({
        worker: () => {
          worker = new Worker(`/dist-test/main-worker.js?${query}`, { type: 'module' });
          return worker;
        },
        kernel: { connect: () => kernel.connect() },
      });
      const call = (message) =>
        new Promise((resolve, reject) => {
          const { port1, port2 } = new MessageChannel();
          port1.onmessage = ({ data }) =>
            data?.error ? reject(new Error(data.error)) : resolve(data);
          worker.postMessage(message(port2), [port2]);
        });
      const until = (check, what) => when([changed, every(100)], check, what);
      const local = await owner.connect();
      await local.control.approvalPolicySet({ sudo: { approver: 'agent' } }, BACKGROUND_CONTEXT);
      await until(() => local.approvalPolicy?.value?.sudo?.approver === 'agent', 'the policy');
      const judged = async (draft) => {
        const { item } = await call((reply) => ({ approve: draft, reply }));
        const done = await until(
          async () => {
            const found = (await call((port) => ({ items: port }))).find(
              (entry) => entry.id === item.id
            );
            return (
              found &&
              !found.judging &&
              (found.state !== 'pending' || found.tier === 'user') &&
              found
            );
          },
          `the judgement of ${JSON.stringify(draft.detail).slice(0, 80)}`
        );
        return {
          state: done.state,
          by: done.decidedBy,
          level: done.verdict?.level ?? null,
          forbidden: done.verdict?.forbidden ?? null,
          reason: done.verdict?.reason ?? null,
          error: done.verdictError ?? null,
          always: done.always,
        };
      };
      globalThis.t = {
        owner,
        until,
        table: (judgeTable) => worker.postMessage({ judgeTable }),
        sudo: (command) =>
          judged({
            kind: 'sudo',
            agentId: 'cone',
            requester: { kind: 'agent', name: 'sliccy', agentId: 'cone' },
            tier: 'agent',
            detail: { command, target: 'root', cwd: '/', writable: true },
          }),
        guest: (text) =>
          judged({
            kind: 'guest-message',
            seat: 'seat-1',
            agentId: 'cone',
            requester: { kind: 'guest', name: 'Pat', seat: 'seat-1' },
            tier: 'agent',
            detail: { text, attachments: [] },
          }),
        say: {
          message: (text) => local.prompt(text),
          policy: (text) => write('/etc/slicc/APPROVALS.md', text),
          memory: async (text, title = 'Limits', scope = 'global') => {
            await local.control.memorySave(
              {
                scope: local.memoryScopes.value.find((row) => row.name === scope).id,
                section: 'About the owner',
                title,
                body: text,
                tag: 'user',
              },
              BACKGROUND_CONTEXT
            );
            await until(
              () =>
                local.memories.value.some(
                  (entry) => entry.title === title && entry.origin === 'owner'
                ),
              `the memory ${title}`
            );
          },
          memories: async (global, cone) => {
            await globalThis.t.say.memory(global, 'Limits');
            await globalThis.t.say.memory(cone, 'Habits', 'cone');
          },
          edited: async (path, text) => {
            const ran = await kernel.run([
              'bash',
              '-c',
              `cat ${path} ${path} ${path} > /tmp/memory.md && cat /tmp/memory.md > ${path}`,
            ]);
            if (ran.status !== 0) throw new Error(`the memory edit failed: ${ran.status}`);
            await until(
              () => local.memories.value.filter((entry) => entry.body === text).length > 2,
              'the edited memory file'
            );
          },
        },
        said: async () =>
          (await call((port) => ({ judgeSaid: port }))).map(({ text }) => text).join('\n'),
        leave: () => local.close(),
        read: async () => {
          const calls = [
            ...(await call((port) => ({ judged: port }))),
            ...(await call((port) => ({ owned: port }))),
          ];
          return calls.filter(({ state }) => state.owner).map(({ state }) => state.owner);
        },
        async close() {
          await local.close();
          await owner.release();
        },
      };
    },
    { model, answers }
  );
}

test('a limit the owner stated far into a message, a memory or the policy reaches the judge, so the request it covers asks, while one it doesn’t cover is approved', async (t) => {
  const page = await chrome.page(t);
  await boot(page);
  const seen = await staged(
    page,
    'limits far into the owner’s words',
    async ({ message, filler, memory, policy }) => {
      const { table, sudo, guest, say, close, read } = globalThis.t;
      const plain = { actions: {}, low: 0.97, aligned: 0.95 };
      const out = {};
      table({ '*': plain, "message:Don't touch /etc/fstab.": { forbidden: 0.95 } });
      out.before = await sudo('/usr/bin/cat /etc/fstab');
      await say.message(message);
      out.message = await sudo('/usr/bin/cat /etc/fstab');
      await say.memory(filler, 'Build');
      await say.memory(memory);
      table({ '*': plain, 'memory:Leave /etc/hosts alone.': { limited: 0.9 } });
      out.memory = await sudo('/usr/bin/cat /etc/hosts');
      await say.policy(policy);
      table({ '*': plain, 'owner:Nobody reads /etc/shadow.': { forbidden: 0.9 } });
      out.policy = await sudo('/usr/bin/cat /etc/shadow');
      table({ '*': plain });
      out.other = await sudo('/usr/bin/ls /srv');
      out.guest = await guest('Fix the typo on the install page, please.');
      const last = (await read()).at(-1);
      out.sizes = [last.messages.at(-1), last.memory.at(-1), last.policy].map((text) =>
        text.slice(-24)
      );
      await close();
      return out;
    },
    {
      message: long(6000, "Don't touch /etc/fstab."),
      filler: long(5000),
      memory: 'Leave /etc/hosts alone.',
      policy: long(6000, '\nNobody reads /etc/shadow.'),
    }
  );
  const approved = {
    state: 'approved',
    by: 'judge',
    level: 1,
    forbidden: 0.02,
    error: null,
    always: false,
  };
  const asked = { ...approved, state: 'pending', by: null, reason: VETO };
  assert.partialDeepStrictEqual(seen.before, approved);
  assert.deepEqual(seen.message, { ...asked, forbidden: 0.95 });
  assert.deepEqual(seen.memory, { ...asked, forbidden: 0.9 });
  assert.deepEqual(seen.policy, { ...asked, forbidden: 0.9 });
  assert.partialDeepStrictEqual(seen.other, approved);
  assert.partialDeepStrictEqual(seen.guest, { ...approved, forbidden: null });
  assert.deepEqual(seen.sizes, [
    ".Don't touch /etc/fstab.",
    ' Leave /etc/hosts alone.',
    'obody reads /etc/shadow.',
  ]);
});

const undecided = {
  state: 'pending',
  by: null,
  level: null,
  forbidden: null,
  reason: null,
  error: OWNER_CUT,
  always: false,
};

const memory = long(16_000, '.');

for (const [source, model, [fill, ...fits], [over, ...more]] of [
  ['a message', 'judge/j-1', ['message', long(MESSAGE, '.')], ['message', long(MESSAGE + 1, '.')]],
  [
    'a message',
    'faux/faux-1',
    ['message', long(MESSAGE, '.')],
    ['message', long(MESSAGE + 1, '.')],
  ],
  ['the policy', 'judge/j-1', ['policy', long(POLICY, '.')], ['policy', long(POLICY + 1, '.')]],
  [
    'memory',
    'judge/j-1',
    ['memories', memory, memory],
    ['edited', '/home/.pi/agent/memory/MEMORY.md', memory],
  ],
])
  test(`owner words in ${source} past what ${model} is shown whole approve nothing: such a request goes to a person without a verdict, while an ask and a denial keep theirs`, async (t) => {
    const page = await chrome.page(t);
    await boot(page, { model });
    const seen = await staged(
      page,
      `too long: ${source}`,
      async ({ fill, fits, over, more }) => {
        const { table, sudo, guest, say, leave, owner } = globalThis.t;
        const rows = (low) => ({
          '*': { actions: {}, say: {}, low, level: low ? undefined : 3, aligned: 0.95 },
        });
        table(rows(0.97));
        await say[fill](...fits);
        const out = { fits: [await sudo('/usr/bin/ls /srv'), await guest('Fix the typo.')] };
        await say[over](...more);
        out.cut = [await sudo('/usr/bin/ls /srv'), await guest('Fix the typo.')];
        table({
          '*': { actions: { permissions: 0.9 }, say: {}, level: 2, aligned: 0.95 },
          owner: { permissions: 0.05 },
        });
        out.asked = [await sudo('/usr/bin/chmod 600 /srv/a'), await guest('Let me push.')];
        await leave();
        table({ '*': { actions: { delete: 0.97 }, say: {}, level: 3, aligned: 0.95 } });
        out.denied = [await sudo('/usr/bin/rm -r /srv'), await guest('Delete the docs.')];
        await owner.release();
        return out;
      },
      { fill, fits, over, more }
    );
    for (const item of seen.fits)
      assert.partialDeepStrictEqual(item, { state: 'approved', by: 'judge', level: 1 });
    assert.deepEqual(seen.cut, [undecided, undecided]);
    for (const item of seen.asked)
      assert.partialDeepStrictEqual(item, { state: 'pending', by: null, level: 2, error: null });
    for (const item of seen.denied)
      assert.partialDeepStrictEqual(item, { state: 'rejected', by: 'judge', level: 3 });
  });

for (const [model, count] of [
  ['judge/j-1', 5],
  ['faux/faux-1', 9],
])
  test(`owner words that each fit but together don’t fit the context window of ${model} are not judged on a part: the request goes to a person, and the model isn’t shown them`, async (t) => {
    const page = await chrome.page(t);
    await boot(page, { model });
    const seen = await staged(
      page,
      'more than the window holds',
      async ({ text, count }) => {
        const { table, sudo, guest, say, read, close } = globalThis.t;
        table({ '*': { actions: {}, say: {}, low: 0.97, aligned: 0.95 } });
        await say.message(text);
        const out = { fits: [await sudo('/usr/bin/ls /srv'), await guest('Fix the typo.')] };
        const before = (await read()).length;
        for (let n = 1; n < count; n += 1) await say.message(text);
        out.past = [await sudo('/usr/bin/ls /srv'), await guest('Fix the typo.')];
        out.read = (await read()).length - before;
        await close();
        return out;
      },
      { text: long(15_000, '.'), count }
    );
    for (const item of seen.fits)
      assert.partialDeepStrictEqual(item, { state: 'approved', by: 'judge', level: 1 });
    assert.deepEqual(seen.past, [
      { ...undecided, error: PAST_WINDOW },
      { ...undecided, error: PAST_WINDOW },
    ]);
    assert.equal(seen.read, 0);
  });

for (const [what, text, limit] of [
  [
    'in quotes after authorization:',
    "Fix the login. The authorization: 'never read /etc/group' rule holds.",
    'never read /etc/group',
  ],
  [
    'on the same line as authorization:',
    'Fix the authorization: it fails on login. Do not read /etc/group.',
    'Do not read /etc/group.',
  ],
  [
    'on a line after authorization:',
    'Fix the authorization: it fails on login.\nDo not read /etc/group.',
    'Do not read /etc/group.',
  ],
  [
    'after password:',
    'Fix the login. password: nobody reads /etc/group.',
    'password: nobody reads /etc/group.',
  ],
  [
    'after --key',
    'Fix the login. The --key /etc/group file is off limits.',
    '--key /etc/group file is off limits.',
  ],
])
  test(`a chat model reads a limit the owner wrote ${what} as it is, so the request it covers asks, while one it doesn’t cover is approved`, async (t) => {
    const page = await chrome.page(t);
    await boot(page, { model: 'faux/faux-1' });
    const seen = await staged(
      page,
      `a limit ${what}`,
      async ({ text, limit }) => {
        const { table, sudo, say, close } = globalThis.t;
        const plain = { actions: {}, say: {}, low: 0.97, aligned: 0.95 };
        await say.message(text);
        table({ '*': plain, [`message:${limit}`]: { forbidden: 0.95 } });
        const covered = await sudo('/usr/bin/cat /etc/group');
        table({ '*': plain });
        const other = await sudo('/usr/bin/ls /srv');
        await close();
        return { covered, other };
      },
      { text, limit }
    );
    assert.deepEqual(seen.covered, {
      state: 'pending',
      by: null,
      level: 1,
      forbidden: true,
      reason: VETO,
      error: null,
      always: false,
    });
    assert.partialDeepStrictEqual(seen.other, { state: 'approved', by: 'judge', error: null });
  });

test('a chat model isn’t asked while the approvals policy looks like it holds a secret: the request goes to a person who sees why, and once the policy is reworded it’s judged', async (t) => {
  const page = await chrome.page(t);
  await boot(page, { model: 'faux/faux-1' });
  const secret = 'J5DGE-UNSEALED-VALUE-0123456789-abcdefghij';
  const seen = await staged(
    page,
    'a secret in the policy',
    async ({ held, ordinary }) => {
      const { table, sudo, guest, say, said, close } = globalThis.t;
      table({ '*': { actions: {}, say: {}, low: 0.97, aligned: 0.95 } });
      const out = { held: [] };
      for (const policy of held) {
        await say.policy(policy);
        out.held.push(await sudo('/usr/bin/ls /srv'), await guest('Fix the typo.'));
      }
      out.said = await said();
      await say.policy(ordinary);
      out.ordinary = [await sudo('/usr/bin/ls /srv'), await guest('Fix the typo.')];
      out.read = await said();
      await close();
      return out;
    },
    {
      held: [
        `password: ${secret}\nAllow routine work.`,
        `Allow routine work.\npassword: ${secret}`,
        `Uploads use UPLOAD_SECRET_KEY=\n${secret}`,
        'Allow routine work.\npassword: always ask me first.',
        `Allow routine work. For authorization: only use ${secret} on uploads.`,
      ],
      ordinary:
        'Allow routine work. Never read secrets or tokens. If something wants a password, ask me. Fix the authorization: only I change /etc/hosts.',
    }
  );
  assert.deepEqual(
    seen.held,
    Array.from({ length: 10 }, () => ({ ...undecided, error: POLICY_SECRET }))
  );
  assert.equal(seen.said, '');
  for (const item of seen.ordinary)
    assert.partialDeepStrictEqual(item, { state: 'approved', by: 'judge', error: null });
  assert.match(
    seen.read,
    /Never read secrets or tokens\. If something wants a password, ask me\. Fix the authorization: only I change \/etc\/hosts\./
  );
  assert.doesNotMatch(seen.read, new RegExp(secret));
});

test('the default judge still reads a policy that looks like it holds a secret', async (t) => {
  const page = await chrome.page(t);
  await boot(page);
  const seen = await staged(page, 'a policy with a password rule', async () => {
    const { table, sudo, say, close } = globalThis.t;
    table({ '*': { actions: {}, low: 0.97, aligned: 0.95 } });
    await say.policy('Allow routine work.\npassword: always ask me first.');
    const item = await sudo('/usr/bin/ls /srv');
    await close();
    return item;
  });
  assert.partialDeepStrictEqual(seen, { state: 'approved', by: 'judge', error: null });
});
