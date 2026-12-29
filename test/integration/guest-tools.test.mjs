import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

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
};

const bash = (command) => ({ tool: { name: 'bash', args: { command } } });
const code = (source) => ({ tool: { name: 'codemode', args: { code: source } } });
const answer = (text) => ({ answer: text });
const refused = (reason) => `<harness>\n[error] Tool call blocked: ${reason}\n</harness>`;

async function boot(page, options = {}) {
  await page.init(helpers);
  await page.goto('/');
  await staged(
    page,
    'the guest-tools agent',
    async ({
      steps,
      later = [],
      judge = null,
      persist = null,
      files = {},
      seed = null,
      extra = [],
    }) => {
      for (const [path, text] of Object.entries(files)) await window.write(path, text);
      if (seed) {
        const seeded = await new Promise((resolve) => {
          const worker = new Worker(`/dist-test/legacy-worker.js?${seed}`, { type: 'module' });
          worker.onmessage = ({ data }) => {
            worker.terminate();
            resolve(data);
          };
        });
        if (seeded.error) throw new Error(seeded.error);
      }
      const { bootKernel } = await import('/kernel.js');
      await import('/dist-test/page.js');
      const kernel = await bootKernel();
      let lives = 0;
      let worker;
      const url = (list) =>
        `/dist-test/main-worker.js?${new URLSearchParams([
          ...(judge
            ? [['judge', ''], ...judge.map((step) => ['judge-step', JSON.stringify(step)])]
            : []),
          ...(persist ? [['persist', persist]] : []),
          ...extra,
          ...list.map((step) => ['step', JSON.stringify(step)]),
        ])}`;
      const owner = await startTracked({
        worker: () => {
          lives += 1;
          worker = new Worker(url(lives === 1 ? steps : later), { type: 'module' });
          return worker;
        },
        kernel: { connect: () => kernel.connect() },
      });
      const until = (check, what) => when([changed, every(100)], check, what);
      const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const hub = {
        minted: 0,
        async mint() {
          this.minted += 1;
          return { id: `seat-${this.minted}`, url: `https://hub.test/join/seat-${this.minted}` };
        },
        async revoke() {},
      };
      const r = { owner, until, pause, hub, gate: (name) => worker.postMessage({ gate: name }) };
      r.edit = (patch) =>
        new Promise((resolve) => {
          const { port1, port2 } = new MessageChannel();
          port1.onmessage = ({ data }) => resolve(data);
          worker.postMessage({ editApproval: patch, edited: port2 }, [port2]);
        });
      r.mcpCalls = () =>
        new Promise((resolve) => {
          const { port1, port2 } = new MessageChannel();
          port1.onmessage = ({ data }) => resolve(data);
          worker.postMessage({ mcpCalls: port2 }, [port2]);
        });
      r.stored = () =>
        new Promise((resolve) => {
          const { port1, port2 } = new MessageChannel();
          port1.onmessage = ({ data }) => resolve(data);
          worker.postMessage({ items: port2 }, [port2]);
        });
      r.open = async () => {
        r.local = await owner.connect();
        r.model = createAgentModel(r.local, { guests: hub });
        await r.model.agent.ready();
        return r;
      };
      r.mint = async (tools, messages = 'off') => {
        const minted = await r.model.guests.mint('cone', {
          label: 'Anna',
          expiresAt: null,
          gates: { messages, tools },
        });
        return minted.seat.id;
      };
      r.join = (seat) =>
        owner
          .port({ guest: { id: seat, label: 'Anna' } })
          .then(connectGuest)
          .then(track);
      r.send = (guest, text, whenBusy = 'followUp') =>
        guest.control.send({ text, whenBusy, requestId: null }, BACKGROUND_CONTEXT);
      r.prompt = (text, whenBusy = 'followUp', agentId = 'cone') =>
        r.local.control.send({ text, whenBusy, requestId: null, agentId }, BACKGROUND_CONTEXT);
      r.entries = (agentId = 'cone') => r.local.views.value?.[agentId]?.entries ?? [];
      r.said = (agentId) =>
        r
          .entries(agentId)
          .flatMap((entry) =>
            entry.kind === 'pi.assistant'
              ? (entry.model?.[0]?.content ?? [])
                  .filter((block) => block.type === 'text')
                  .map((block) => block.text)
              : []
          );
      r.results = (agentId) =>
        r
          .entries(agentId)
          .filter((entry) => entry.kind === 'pi.tool-result')
          .map((entry) =>
            (entry.model?.[0]?.content ?? [])
              .map((block) => block.text ?? '')
              .join('')
              .trim()
          );
      r.items = () => (r.local.approvals.value ?? []).filter((item) => item.kind === 'guest-tool');
      r.asked = () =>
        r.model.approvals
          .list()
          .filter((approval) => approval.kind === 'guest-tool')
          .map(({ id, tool, summary }) => ({ id, tool, summary }));
      r.decide = async (decision, reason) => {
        const [first] = await until(() => r.asked().length && r.asked(), 'a tool call to ask');
        await r.model.approvals.decide(first.id, decision, reason);
        await until(() => !r.asked().some((item) => item.id === first.id), 'the answer');
        return first;
      };
      r.when = (check, what, quietMs = 60_000) =>
        new Promise((resolve, reject) => {
          r.waiting = what;
          const offs = [];
          let done = false;
          let timer;
          const stop = (settle, value) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            for (const off of offs.splice(0)) off();
            settle(value);
          };
          const arm = () => {
            clearTimeout(timer);
            timer = setTimeout(() => {
              stop(
                reject,
                new Error(`no progress for ${Math.round(quietMs / 1000)} s waiting for ${what}`)
              );
            }, quietMs);
          };
          const look = () => {
            if (done || !offs.length) return;
            arm();
            const value = check();
            if (value) stop(resolve, value);
          };
          offs.push(
            r.local.views.subscribe(look),
            r.local.approvals.subscribe(look),
            r.model.approvals.on('approvals', look)
          );
          look();
          if (!done) arm();
        });
      r.ran = (agentId, path) =>
        until(() => r.results(agentId).at(-1)?.includes(path) && r.results(agentId).at(-1), path);
      globalThis.r = r;
    },
    options
  );
}

test('a guest run waits for the owner: an approved bash runs, a denied one never does and the model is told why, while the owner’s own run in the same cone is ungated', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    steps: [
      bash('echo owner-ran'),
      answer('Owner done.'),
      bash('echo guest-approved'),
      answer('Approved ran.'),
      bash('touch /tmp/guest-denied'),
      answer('Denied.'),
      bash('test -e /tmp/guest-denied && echo ran || echo never'),
      answer('Checked.'),
    ],
  });
  const seen = await staged(page, 'a guest run waits for', async () => {
    const { until, pause, open, mint, join, send, prompt, said, results, items, asked, decide } =
      globalThis.r;
    await open();
    const seat = await mint('user');
    await prompt('Run something.');
    await until(() => said().includes('Owner done.'), 'the owner run');
    const out = { ownerItems: items().length };
    const guest = await join(seat);
    await send(guest, 'Make a file.');
    await until(() => asked().length === 1, 'the first guest call to be asked');
    await pause(300);
    out.waiting = { asked: asked().map(({ tool, summary }) => ({ tool, summary })) };
    out.waiting.results = results().length;
    await decide('once');
    await until(() => said().includes('Approved ran.'), 'the approved run');
    await send(guest, 'Make another.');
    await decide('deny', 'Not now.');
    await until(() => said().includes('Denied.'), 'the denied run');
    await prompt('Check the file.');
    await until(() => said().includes('Checked.'), 'the owner check');
    out.said = said();
    out.results = results();
    out.states = items().map((item) => `${item.state}:${item.decidedBy}`);
    await guest.close();
    return out;
  });
  assert.equal(seen.ownerItems, 0);
  assert.deepEqual(seen.waiting, {
    asked: [{ tool: 'bash', summary: 'echo guest-approved' }],
    results: 1,
  });
  assert.deepEqual(seen.said, ['Owner done.', 'Approved ran.', 'Denied.', 'Checked.']);
  assert.equal(seen.results[0], 'owner-ran');
  assert.equal(seen.results[1], 'guest-approved');
  assert.equal(
    seen.results[2],
    refused('The owner declined this tool call in a run a guest started. Not now.')
  );
  assert.equal(seen.results[3], 'never');
  assert.deepEqual(seen.states, ['approved:owner', 'rejected:owner']);
});

test('a guest tool call shows its arguments in full as pretty JSON, and arguments over 64 KiB as a prefix marked truncated, with the cut summary left empty', async (t) => {
  const page = await chrome.page(t);
  const script = [
    'try {',
    "  await tools.bash({ command: 'x'.repeat(70000) });",
    '} catch (error) {',
    "  text('denied');",
    '}',
  ].join('\n');
  await boot(page, {
    steps: [bash(''), answer('Empty.'), code(script), answer('Long.')],
  });
  const seen = await staged(page, 'a guest tool call shows', async () => {
    const { until, open, mint, join, send, said, decide } = globalThis.r;
    await open();
    const guest = await join(await mint('user'));
    const shown = () =>
      globalThis.r.model.approvals.list().filter((approval) => approval.kind === 'guest-tool');
    const look = () => {
      const [first] = shown();
      return {
        tool: first.tool,
        summary: first.summary,
        args: first.args,
        ...(first.argsTruncated ? { argsTruncated: true } : {}),
      };
    };
    await send(guest, 'Run nothing.');
    await until(() => shown().length === 1, 'the empty call to be asked');
    const empty = look();
    await decide('deny');
    await until(() => said().includes('Empty.'), 'the empty run');
    await send(guest, 'Run a long one.');
    await decide('once');
    await until(() => shown()[0]?.tool === 'bash', 'the long call to be asked');
    const long = look();
    await decide('deny');
    await until(() => said().includes('Long.'), 'the long run');
    await guest.close();
    return { empty, long };
  });
  assert.deepEqual(seen.empty, { tool: 'bash', summary: '', args: '{\n  "command": ""\n}' });
  const whole = JSON.stringify({ command: 'x'.repeat(70_000) }, null, 2);
  assert.equal(seen.long.args, whole.slice(0, 65_536));
  assert.equal(seen.long.argsTruncated, true);
  assert.equal(seen.long.summary, '');
});

test("a guest run's codemode script hits the same gate for each nested bash: one approved runs, one denied comes back blocked", async (t) => {
  const page = await chrome.page(t);
  const script = [
    'const ok = await tools.bash({ command: "echo nested-ok" });',
    'let denied;',
    'try {',
    '  denied = (await tools.bash({ command: "touch /tmp/nested-denied" })).output;',
    '} catch (error) {',
    '  denied = String(error.message ?? error);',
    '}',
    'text(ok.output.trim());',
    'text(denied);',
  ].join('\n');
  await boot(page, {
    steps: [
      code(script),
      answer('Scripted.'),
      bash('test -e /tmp/nested-denied && echo ran || echo never'),
      answer('Checked.'),
    ],
  });
  const seen = await staged(page, 'a guest run’s codemode script', async () => {
    const { until, open, mint, join, send, prompt, said, results, decide } = globalThis.r;
    await open();
    const guest = await join(await mint('user'));
    await send(guest, 'Try a script.');
    const out = { asked: [] };
    for (const decision of ['once', 'once', 'deny']) {
      const asked = await decide(decision);
      out.asked.push(`${asked.tool}: ${asked.summary.split('\n')[0]}`);
    }
    await until(() => said().includes('Scripted.'), 'the script run');
    await prompt('Check the file.');
    await until(() => said().includes('Checked.'), 'the owner check');
    out.results = results();
    await guest.close();
    return out;
  });
  assert.deepEqual(seen.asked, [
    'codemode: const ok = await tools.bash({ command: "echo nested-ok" });',
    'bash: echo nested-ok',
    'bash: touch /tmp/nested-denied',
  ]);
  assert.match(seen.results[0], /nested-ok/);
  assert.match(
    seen.results[0],
    /Tool call blocked: The owner declined this tool call in a run a guest started\./
  );
  assert.equal(seen.results[1], 'never');
});

test("a guest run's script gets no MCP tools or resources, and one named anyway is refused before it reaches the server, while the owner's script uses them", async (t) => {
  const page = await chrome.page(t);
  const script = [
    'const names = ALL_TOOLS.map((tool) => tool.name).filter((name) => /mcp/.test(name));',
    'const tried = [];',
    'for (const call of [',
    "  () => tools.mcp__calendar__remove({ id: 'party' }),",
    '  () => tools.list_mcp_resources({}),',
    "  () => tools.read_mcp_resource({ server: 'calendar', uri: 'note://1' }),",
    ']) {',
    '  try {',
    '    tried.push(JSON.stringify(await call()));',
    '  } catch (error) {',
    "    tried.push(String(error.message ?? error).split(' does not exist')[0]);",
    '  }',
    '}',
    'text(JSON.stringify({ names, tried, search: typeof searchTools }));',
  ].join('\n');
  const owners = [
    "const removed = await tools.mcp__calendar__remove({ id: 'mine' });",
    "const listed = await tools.list_mcp_resources({ server: 'calendar' });",
    'return JSON.stringify({ removed: removed.content[0].text, listed: listed.resources.length });',
  ].join('\n');
  await boot(page, {
    files: {
      '/home/.pi/agent/mcp.json': JSON.stringify({
        mcpServers: { calendar: { url: 'https://mcp.test/mcp' } },
      }),
    },
    extra: [
      ['relay', 'mcp.test'],
      ['mcp-tools', JSON.stringify(['remove'])],
    ],
    steps: [code(script), answer('Scripted.'), code(owners), answer('Owned.')],
  });
  const seen = await staged(page, "a guest run's script and the MCP server", async () => {
    const { until, open, mint, join, send, prompt, said, results, decide, asked, mcpCalls } =
      globalThis.r;
    await open();
    const guest = await join(await mint('user'));
    const before = await mcpCalls();
    await send(guest, 'Clean up the calendar.');
    const out = { asked: [(await decide('once')).tool] };
    await until(() => said().includes('Scripted.'), 'the script run');
    out.guest = (await mcpCalls()).slice(before.length);
    await prompt('Remove mine.');
    await until(() => said().includes('Owned.'), 'the owner run');
    out.owner = (await mcpCalls()).slice(before.length);
    out.later = asked().length;
    out.results = results().map((text) => text.split('Output:\n')[1]);
    await guest.close();
    return out;
  });
  assert.deepEqual(seen.asked, ['codemode']);
  assert.deepEqual(JSON.parse(seen.results[0]), {
    names: [],
    tried: ['tools.mcp__calendar__remove', 'tools.list_mcp_resources', 'tools.read_mcp_resource'],
    search: 'function',
  });
  assert.deepEqual(seen.guest, []);
  assert.deepEqual(JSON.parse(seen.results[1]), { removed: 'remove ran', listed: 1 });
  assert.deepEqual(seen.owner, [
    ['tools/call', 'remove'],
    ['resources/list', null],
  ]);
  assert.equal(seen.later, 0);
});

test("each guest seat's scripts keep a store of their own: what one stores, neither the owner's scripts nor another seat's load, and the other way round", async (t) => {
  const page = await chrome.page(t);
  const seen = code("return JSON.stringify({ seen: load('note') ?? null });");
  await boot(page, {
    steps: [
      code("store('note', 'owner'); return 'stored';"),
      answer('Owner stored.'),
      code(
        "const seen = load('note') ?? null; store('note', 'first'); return JSON.stringify({ seen });"
      ),
      answer('First done.'),
      seen,
      answer('Second done.'),
      seen,
      answer('First again.'),
      seen,
      answer('Owner done.'),
    ],
  });
  const out = await staged(page, "two seats' stores and the owner's", async () => {
    const { until, open, mint, join, send, prompt, said, results, decide } = globalThis.r;
    await open();
    const step = async (send, text) => {
      await send();
      if (!text.startsWith('Owner')) await decide('once');
      await until(() => said().includes(text), text);
    };
    await step(() => prompt('Store it.'), 'Owner stored.');
    const first = await join(await mint('user'));
    await step(() => send(first, 'Look.'), 'First done.');
    const second = await join(await mint('user'));
    await step(() => send(second, 'Look.'), 'Second done.');
    await step(() => send(first, 'Look again.'), 'First again.');
    await step(() => prompt('Load it.'), 'Owner done.');
    await first.close();
    await second.close();
    return results().map((text) => text.split('Output:\n')[1]);
  });
  assert.deepEqual(out, [
    'stored',
    '{"seen":null}',
    '{"seen":null}',
    '{"seen":"first"}',
    '{"seen":"owner"}',
  ]);
});

test("a guest run's workflow keeps its agent() steps under the guest gate: the step's bash is asked, and a denied one never runs", async (t) => {
  const page = await chrome.page(t);
  const script = [
    "export const meta = { name: 'guested', description: 'A guest workflow.' };",
    "return agent('bash touch /tmp/workflow-guest');",
  ].join('\n');
  await boot(page, {
    extra: [['scoop-say', '']],
    steps: [
      { tool: { name: 'workflow', args: { action: 'run', script, wait: true } } },
      answer('Workflowed.'),
      bash('test -e /tmp/workflow-guest && echo ran || echo never'),
      answer('Checked.'),
    ],
  });
  const seen = await staged(page, 'a guest run’s workflow keeps', async () => {
    const { until, open, mint, join, send, prompt, said, results, decide } = globalThis.r;
    await open();
    const guest = await join(await mint('user'));
    await send(guest, 'Run a workflow.');
    const out = { asked: [] };
    const first = await decide('once');
    out.asked.push(first.tool);
    const second = await decide('deny', 'Not from a workflow.');
    out.asked.push(`${second.tool}: ${second.summary}`);
    await until(() => said().includes('Workflowed.'), 'the workflow run');
    await prompt('Check the file.');
    await until(() => said().includes('Checked.'), 'the owner check');
    out.results = results();
    await guest.close();
    return out;
  });
  assert.deepEqual(seen.asked, ['workflow', 'bash: touch /tmp/workflow-guest']);
  assert.match(
    seen.results[0],
    /^"ran: .*The owner declined this tool call in a run a guest started\. Not from a workflow\./
  );
  assert.equal(seen.results[1], 'never');
});

test("a scoop a guest run starts with agent from bash stays under the guest gate: the scoop's own bash is asked, and a denied one never runs", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    extra: [['scoop-say', '']],
    steps: [
      bash("agent --prompt 'bash touch /tmp/agent-guest'"),
      answer('Delegated.'),
      bash('test -e /tmp/agent-guest && echo ran || echo never'),
      answer('Checked.'),
    ],
  });
  const seen = await staged(page, 'a scoop a guest run starts', async () => {
    const { until, open, mint, join, send, prompt, said, results, decide } = globalThis.r;
    await open();
    const guest = await join(await mint('user'));
    await send(guest, 'Delegate it.');
    const out = { asked: [] };
    const first = await decide('once');
    out.asked.push(`${first.tool}: ${first.summary}`);
    const second = await decide('deny', 'Not from a scoop.');
    out.asked.push(`${second.tool}: ${second.summary}`);
    await until(() => said().includes('Delegated.'), 'the delegated run');
    await prompt('Check the file.');
    await until(() => said().includes('Checked.'), 'the owner check');
    out.results = results();
    await guest.close();
    return out;
  });
  assert.deepEqual(seen.asked, [
    "bash: agent --prompt 'bash touch /tmp/agent-guest'",
    'bash: touch /tmp/agent-guest',
  ]);
  assert.match(
    seen.results[0],
    /^ran: [\s\S]*The owner declined this tool call in a run a guest started\. Not from a scoop\./
  );
  assert.equal(seen.results[1], 'never');
});

test('an owner steer into a guest run still leaves the run gated', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    steps: [bash('echo first'), bash('echo after-steer'), answer('Mixed.')],
  });
  const seen = await staged(page, 'an owner steer into a', async () => {
    const { until, pause, open, mint, join, send, prompt, said, results, asked, decide } =
      globalThis.r;
    const { local } = await open();
    const guest = await join(await mint('user'));
    await send(guest, 'Start something.');
    await until(() => asked().length === 1, 'the first guest call');
    await prompt('Then run another.', 'steer');
    await decide('once');
    await until(() => asked().length === 1, 'the call after the owner steer');
    await pause(300);
    const out = { waiting: results().length, asked: asked().map(({ summary }) => summary) };
    await decide('once');
    await until(() => said().includes('Mixed.'), 'the mixed run');
    out.results = results();
    await guest.close();
    return out;
  });
  assert.deepEqual(seen.asked, ['echo after-steer']);
  assert.equal(seen.waiting, 1);
  assert.deepEqual(seen.results, ['first', 'after-steer']);
});

const file = (name, args) => ({ tool: { name, args } });

test('a guest tool call is asked with the path of the file it opens, whatever spelling the model used', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    files: {
      '/home/Anna\u2019s.txt': 'curly',
      '/home/at.txt': 'plain',
      '/home/@types/at.txt': 'typed',
    },
    steps: [
      file('read', { path: "/home/Anna's.txt" }),
      file('read', { path: '@types/at.txt' }),
      file('write', { path: '/home/two\u3000words.txt', content: 'written' }),
      file('read', { path: 'at.txt' }),
      bash('cat "/home/two\u3000words.txt"'),
      answer('Done.'),
    ],
  });
  const seen = await staged(page, 'the paths asked', async () => {
    const { owner, open, until, mint, join, send, decide, said, results } = globalThis.r;
    await open();
    await send(await join(await mint('user')), 'Go.');
    const asked = [];
    for (let count = 0; count < 5; count++) asked.push((await decide('once')).summary);
    await until(() => said().includes('Done.'), 'the end');
    const out = { asked, results: results() };
    await owner.release();
    return out;
  });
  assert.deepEqual(seen.asked.slice(0, 2), ['/home/Anna\u2019s.txt', '@types/at.txt']);
  assert.equal(JSON.parse(seen.asked[2]).path, '/home/two\u3000words.txt');
  assert.equal(seen.asked[3], 'at.txt');
  assert.deepEqual(
    seen.results.filter((_, at) => at !== 2),
    ['curly', 'typed', 'plain', 'written']
  );
});

test('a file call that waits over a reload opens the file it was asked for, and fails if that is gone', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    persist: `/.slicc/guest-paths-${Date.now()}`,
    files: { "/home/Anna's.txt": 'straight' },
    steps: [file('read', { path: "/home/Anna's.txt" })],
    later: [answer('Reloaded.')],
  });
  const seen = await staged(page, 'a reload while a file call waits', async () => {
    const { owner, open, until, mint, join, send, decide, asked, said, results } = globalThis.r;
    await open();
    await send(await join(await mint('user')), 'Go.');
    await until(() => asked().length, 'the call to be asked');
    await globalThis.r.local.close();
    await window.write('/home/Anna\u2019s.txt', 'curly');
    const home = await (await navigator.storage.getDirectory()).getDirectoryHandle('home');
    await home.removeEntry("Anna's.txt");
    await owner.restart();
    await open();
    const { summary } = await decide('once');
    await until(() => said().includes('Reloaded.'), 'the run after the reload');
    const out = { summary, results: results() };
    await owner.release();
    return out;
  });
  assert.equal(seen.summary, "/home/Anna's.txt");
  assert.equal(seen.results.length, 1);
  assert.match(seen.results[0], /ENOENT: \/home\/Anna's\.txt/);
});

test('a reload while a guest tool call waits rejoins the same review: it is asked once, and runs once approved', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    persist: `/.slicc/guest-tools-${Date.now()}`,
    steps: [bash('echo after-reload')],
    later: [answer('Reloaded.')],
  });
  const seen = await page.run(
    { label: 'a reload while a guest tool call waits', marker: () => globalThis.r.waiting ?? null },
    async () => {
      const r = globalThis.r;
      const { owner, when, pause, open, mint, join, send, said, results, items, asked } = r;
      r.waiting = 'the guest';
      await open();
      const guest = await join(await mint('user'));
      await send(guest, 'Run it.');
      await when(() => asked().length === 1, 'the call to be asked');
      const before = asked()[0].id;
      r.waiting = 'the reload';
      await r.local.close();
      await owner.restart();
      await open();
      await when(() => asked().length === 1, 'the call after the reload');
      r.waiting = 'a second ask';
      await pause(500);
      const [again] = asked();
      const out = { same: again.id === before, asked: asked().length, items: items().length };
      r.waiting = 'the decision';
      await r.model.approvals.decide(again.id, 'once');
      await when(() => said().includes('Reloaded.'), 'the run after the reload');
      out.results = results();
      out.after = items().map((item) => item.state);
      return out;
    }
  );
  assert.deepEqual(seen, {
    same: true,
    asked: 1,
    items: 1,
    results: ['after-reload'],
    after: ['approved'],
  });
});

test('aborting the conversation withdraws its waiting guest tool call, which never runs', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    steps: [
      bash('touch /tmp/guest-aborted'),
      bash('test -e /tmp/guest-aborted && echo ran || echo never'),
      answer('Checked.'),
    ],
  });
  const seen = await staged(page, 'aborting the conversation withdraws its', async () => {
    const { until, open, mint, join, send, prompt, said, results, items, asked } = globalThis.r;
    const { local } = await open();
    const guest = await join(await mint('user'));
    await send(guest, 'Make a file.');
    await until(() => asked().length === 1, 'the call to be asked');
    await local.control.abort(BACKGROUND_CONTEXT);
    await until(() => items()[0]?.state !== 'pending', 'the item to end');
    const out = { item: `${items()[0].state}:${items()[0].reason}`, asked: asked().length };
    await prompt('Check the file.');
    await until(() => said().includes('Checked.'), 'the owner check');
    out.last = results().at(-1);
    await guest.close();
    return out;
  });
  assert.deepEqual(seen, { item: 'withdrawn:aborted', asked: 0, last: 'never' });
});

test('with the judge as the tools gate and nobody there, the judge allows a call that fits the owner’s intent and declines a harmful one with its level’s reason', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    judge: [
      { low: 0.97, aligned: 0.95 },
      { low: 0.03, aligned: 0.05 },
    ],
    steps: [
      answer('Noted.'),
      bash('echo judged-ok'),
      bash('touch /tmp/judged-denied'),
      answer('Judged.'),
    ],
    files: {
      '/home/.pi/agent/settings.json': JSON.stringify({ approvals: { judgeModel: 'judge/j-1' } }),
    },
  });
  const seen = await staged(page, 'with the judge as the', async () => {
    const { until, open, mint, join, send, prompt, said, results, items } = globalThis.r;
    await open();
    const seat = await mint('agent');
    await prompt('Only run echo commands today.');
    await until(() => said().includes('Noted.'), 'the owner turn');
    await globalThis.r.local.close();
    const guest = await join(seat);
    await send(guest, 'Run things.');
    await until(async () => {
      const tools = (await globalThis.r.stored()).filter((item) => item.kind === 'guest-tool');
      return tools.length === 2 && tools.every((item) => item.state !== 'pending');
    }, 'both calls to be judged');
    await open();
    await until(() => said().includes('Judged.'), 'the judged run');
    const out = {
      results: results(),
      states: items().map((item) => `${item.state}:${item.decidedBy}`),
    };
    await guest.close();
    return out;
  });
  assert.equal(seen.results[0], 'judged-ok');
  assert.equal(
    seen.results[1],
    refused(
      'The automatic check declined this tool call in a run a guest started: It could harm the system or the work in a way that is hard to undo.'
    )
  );
  assert.deepEqual(seen.states, ['approved:judge', 'rejected:judge']);
});

test('a seat whose tools gate this agent does not know gets every tool call in its runs denied, without asking anyone', async (t) => {
  const page = await chrome.page(t);
  const directory = `/.slicc/guest-unknown-${Date.now()}`;
  const seat = {
    id: 'seat-old',
    label: 'Anna',
    agentId: 'cone',
    expiresAt: null,
    gates: { messages: 'off', tools: 'council' },
    createdAt: Date.now(),
    epoch: 1,
    revoked: null,
  };
  await boot(page, {
    persist: directory,
    seed: new URLSearchParams([
      ['directory', directory],
      ['seat', JSON.stringify(seat)],
    ]).toString(),
    steps: [
      bash('touch /tmp/guest-unknown'),
      bash('test -e /tmp/guest-unknown && echo ran || echo never'),
      answer('Checked.'),
    ],
  });
  const seen = await staged(page, 'a seat whose tools gate', async () => {
    const { until, open, join, send, said, results, items } = globalThis.r;
    await open();
    const guest = await join('seat-old');
    await send(guest, 'Make a file.');
    await until(() => said().includes('Checked.'), 'the guest run');
    const out = { results: results(), items: items().length };
    await guest.close();
    return out;
  });
  assert.deepEqual(seen.results, [
    refused(
      'A guest started this run, and its seat names no review for tool calls that this agent knows.'
    ),
    refused(
      'A guest started this run, and its seat names no review for tool calls that this agent knows.'
    ),
  ]);
  assert.equal(seen.items, 0);
});

test('taint tag entries stored malformed are never reused for a guest bash, and a bios run notice naming one gates the run that takes its lick in as an unknown seat', async (t) => {
  const page = await chrome.page(t);
  const directory = `/.slicc/guest-malformed-${Date.now()}`;
  const malformed = [
    null,
    [],
    { seat: null, tier: '' },
    [null],
    [{ seat: 7, tier: 'user' }],
    [{ seat: null }],
  ];
  await boot(page, {
    persist: directory,
    seed: new URLSearchParams([
      ['directory', directory],
      ...malformed.map((entry, at) => ['taint-tag', JSON.stringify({ id: `bad-${at}`, entry })]),
    ]).toString(),
    steps: [
      bash('echo tagged'),
      answer('Tagged.'),
      ...malformed.flatMap((_, at) => [
        bash(`touch /tmp/malformed-${at}`),
        answer(`Checked ${at}.`),
      ]),
    ],
  });
  const seen = await staged(
    page,
    'taint tag entries stored malformed',
    async (count) => {
      const { until, open, mint, join, send, said, decide, results } = globalThis.r;
      const { local } = await open();
      const guest = await join(await mint('user'));
      await send(guest, 'Tag it.');
      await decide('once');
      await until(() => said().includes('Tagged.'), 'the guest run');
      const now = Date.now();
      const delivered = [];
      for (let at = 0; at < count; at += 1) {
        const before = said().length;
        const answer = await local.approvalRunNotice({
          id: `bios:k-${at}`,
          phase: 'start',
          agentId: 'cone',
          command: 'ls /root',
          requestedAt: now - 120_000,
          at: now,
          stdout: `/home/cone/.slicc/sudo-runs/k-${at}.out`,
          stderr: `/home/cone/.slicc/sudo-runs/k-${at}.err`,
          tags: [`slicc-taint:bad-${at}`],
        });
        delivered.push(answer);
        await until(
          () => !answer.delivered || said().length > before,
          `the run that takes notice ${at} in`
        );
      }
      const out = { delivered, results: results() };
      await guest.close();
      return out;
    },
    malformed.length
  );
  assert.deepEqual(
    seen.delivered,
    malformed.map(() => ({ delivered: true }))
  );
  assert.deepEqual(seen.results, [
    'tagged',
    ...malformed.map(() =>
      refused(
        'A guest started this run, and its seat names no review for tool calls that this agent knows.'
      )
    ),
  ]);
});

test("a taint tag naming a seat whose id is a built-in property's name, which no seat has, gates the run that takes its lick in as an unknown seat, without asking anyone", async (t) => {
  const page = await chrome.page(t);
  const directory = `/.slicc/guest-inherited-seat-${Date.now()}`;
  const names = ['constructor', '__proto__', 'toString'];
  await boot(page, {
    persist: directory,
    seed: new URLSearchParams([
      ['directory', directory],
      ...names.map((seat) => [
        'taint-tag',
        JSON.stringify({ id: `seat-${seat}`, entry: [{ seat, tier: 'user' }] }),
      ]),
    ]).toString(),
    steps: names.flatMap((seat) => [bash(`touch /tmp/seat-${seat}`), answer(`Checked ${seat}.`)]),
  });
  const seen = await staged(
    page,
    "a taint tag naming a seat whose id is a built-in property's name",
    async (names) => {
      const { until, open, mint, said, results, items } = globalThis.r;
      const { local } = await open();
      await mint('user');
      const now = Date.now();
      const delivered = [];
      for (const [at, seat] of names.entries()) {
        const answer = await local.approvalRunNotice({
          id: `bios:k-${at}`,
          phase: 'start',
          agentId: 'cone',
          command: 'ls /root',
          requestedAt: now - 120_000,
          at: now,
          stdout: `/home/cone/.slicc/sudo-runs/k-${at}.out`,
          stderr: `/home/cone/.slicc/sudo-runs/k-${at}.err`,
          tags: [`slicc-taint:seat-${seat}`],
        });
        delivered.push(answer);
        await until(
          () => !answer.delivered || said().includes(`Checked ${seat}.`),
          `the run that takes the notice for ${seat} in`
        );
      }
      return { delivered, results: results(), items: items().length };
    },
    names
  );
  assert.deepEqual(
    seen.delivered,
    names.map(() => ({ delivered: true }))
  );
  assert.deepEqual(
    seen.results,
    names.map(() =>
      refused(
        'A guest started this run, and its seat names no review for tool calls that this agent knows.'
      )
    )
  );
  assert.equal(seen.items, 0);
});

test('a guest seat with tools off is refused until the owner allows it, then its runs use tools unasked, and taking off back denies them again', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    steps: [bash('echo guest-free'), answer('Free.'), bash('echo guest-again'), answer('Again.')],
  });
  const seen = await staged(page, 'a guest seat with tools', async () => {
    const { until, open, mint, join, send, said, results, items } = globalThis.r;
    const { local } = await open();
    const out = {};
    out.refused = await mint('off').then(
      () => 'minted',
      (error) => error.message
    );
    const set = (allowedToolGates) =>
      local.control.approvalPolicySet({ guests: { allowedToolGates } }, BACKGROUND_CONTEXT);
    await set(['user', 'agent', 'scoop', 'off']);
    const guest = await join(await mint('off'));
    await send(guest, 'Run freely.');
    await until(() => said().includes('Free.'), 'the free run');
    await set(['user', 'agent', 'scoop']);
    await send(guest, 'Run again.');
    await until(() => said().includes('Again.'), 'the second run');
    out.results = results();
    out.items = items().length;
    await guest.close();
    return out;
  });
  assert.equal(
    seen.refused,
    "A guest's tool calls need a review: by a person, the judge or a scoop."
  );
  assert.deepEqual(seen.results, [
    'guest-free',
    refused("A guest's tool calls need a review: by a person, the judge or a scoop."),
  ]);
  assert.equal(seen.items, 0);
});

test('Always on a guest tool call, once the policy offers it, lets only that exact call from that seat through unasked, until the owner forgets it', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    steps: [
      bash('echo always'),
      answer('One.'),
      bash('echo always'),
      bash('echo other'),
      answer('Two.'),
      bash('echo always'),
      answer('Three.'),
      bash('echo always'),
      answer('Four.'),
    ],
  });
  const seen = await staged(page, 'Always on a guest tool', async () => {
    const { until, open, mint, join, send, said, results, asked } = globalThis.r;
    const { local, model } = await open();
    const ctx = BACKGROUND_CONTEXT;
    const out = {};
    const seat = await mint('user');
    const guest = await join(seat);
    const first = async (what) => (await until(() => asked().length && asked(), what))[0];
    await send(guest, 'First.');
    const offered = await first('the first call');
    out.notOffered = (await local.control.decide(offered.id, 'always', null, ctx)).error;
    await local.control.approvalPolicySet({ guests: { always: { tools: true } } }, ctx);
    await local.control.decide(offered.id, 'deny', null, ctx);
    await until(() => said().includes('One.'), 'the first run');
    await send(guest, 'Second.');
    const always = await first('the always call');
    await until(
      () => model.approvals.list().find((item) => item.id === always.id)?.always,
      'the Always offer once the judge is done'
    );
    out.always = (await local.control.decide(always.id, 'always', null, ctx)).state;
    const other = await until(
      () => asked().find((item) => item.id !== always.id),
      'the other call'
    );
    out.other = other.summary;
    await model.approvals.decide(other.id, 'once');
    await until(() => said().includes('Two.'), 'the second run');
    const rules = () => local.guests.value.find((entry) => entry.id === seat).alwaysTools;
    out.rules = rules().map(({ tool, arguments: args }) => `${tool} ${args}`);
    let shown = 0;
    await send(guest, 'Third.');
    await until(() => {
      shown = Math.max(shown, asked().length);
      return said().includes('Three.');
    }, 'the third run');
    out.shownThird = shown;
    out.forgot = await local.control.guestAlwaysForget(seat, rules()[0].approval, ctx);
    await until(() => rules().length === 0, 'the rule to go');
    await send(guest, 'Fourth.');
    const again = await first('the call after forgetting');
    out.again = again.summary;
    await model.approvals.decide(again.id, 'once');
    await until(() => said().includes('Four.'), 'the fourth run');
    out.results = results();
    await guest.close();
    return out;
  });
  assert.equal(seen.notOffered, "Always isn't offered for this request.");
  assert.equal(seen.always, 'approved');
  assert.equal(seen.other, 'echo other');
  assert.deepEqual(seen.rules, ['bash {"command":"echo always"}']);
  assert.equal(seen.shownThird, 0);
  assert.deepEqual(seen.forgot, { removed: true });
  assert.equal(seen.again, 'echo always');
  assert.deepEqual(seen.results, [
    refused('The owner declined this tool call in a run a guest started.'),
    'always',
    'other',
    'always',
    'always',
  ]);
});

test('the guest tool call dialog offers Always allow only while the policy does, and Always there records that exact call on the seat', async (t) => {
  const page = await chrome.page(t);
  await page.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 800,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await boot(page, {
    steps: [bash('echo always'), answer('One.'), bash('echo always'), answer('Two.')],
  });
  const seen = await staged(page, 'the guest tool call dialog', async () => {
    const { until, pause, open, mint, join, send, said, results } = globalThis.r;
    const { local, model } = await open();
    const spectrum = '/node_modules/@ai-ecoverse/slicc-spectrum/dist';
    await import(`${spectrum}/slicc-ui.js`);
    const { createDummyModel } = await import(`${spectrum}/slicc-dummy.js`);
    const app = document.createElement('slicc-app');
    app.style.cssText = 'display:block;width:100vw;height:100vh';
    document.body.style.margin = '0';
    document.body.append(app);
    const dummy = createDummyModel({ storage: localStorage });
    delete dummy.notices;
    delete dummy.tabs;
    delete dummy.approvals;
    app.model = { ...dummy, ...model };
    await customElements.whenDefined('slicc-app');
    const find = (root, selector) => {
      const found = root.querySelector(selector);
      if (found) return found;
      for (const node of root.querySelectorAll('*'))
        if (node.shadowRoot) {
          const inner = find(node.shadowRoot, selector);
          if (inner) return inner;
        }
      return null;
    };
    const dialog = () => find(document, 'dialog[data-approval][data-kind="guest-tool"]');
    const click = async (action) => {
      await pause(600);
      await press(dialog().querySelector(`[data-action="${action}"]`));
      await until(() => !dialog(), 'the dialog to close');
    };
    const trail = [];
    const sample = () => {
      const open = dialog();
      const shownNow = open
        ? [
            open.dataset.approval,
            ...[...open.querySelectorAll('[data-action]')].map((node) => node.dataset.action),
          ].join(',')
        : '-';
      const listed = model.approvals
        .list()
        .map((item) => `${item.id}:${item.always}`)
        .join(' ');
      const items = (local.approvals.value ?? [])
        .map((item) => `${item.id}:${item.state}:${item.always}`)
        .join(' ');
      const frame = `${shownNow} | ${listed} | ${items}`;
      if (trail.at(-1)?.[1] !== frame) trail.push([Math.round(performance.now()), frame]);
    };
    const sampling = setInterval(sample, 5);
    model.approvals.on('approvals', sample);
    local.approvals.subscribe(sample);
    const shown = async () => {
      await until(
        () => (local.approvals.value ?? []).every((item) => !item.judging),
        'the judge to be done'
      );
      await until(() => dialog()?.querySelector('[data-action="once"]'), 'the whole request seen');
      return {
        always: Boolean(dialog().querySelector('[data-action="always"]')),
        text: dialog().textContent.replace(/\s+/g, ' '),
        at: Math.round(performance.now()),
      };
    };
    const seat = await mint('user');
    const guest = await join(seat);
    await send(guest, 'First.');
    await until(dialog, 'the first dialog');
    const off = await shown();
    await click('deny');
    await until(() => said().includes('One.'), 'the first run');
    await local.control.approvalPolicySet(
      { guests: { always: { tools: true } } },
      BACKGROUND_CONTEXT
    );
    await send(guest, 'Second.');
    await until(dialog, 'the second dialog');
    const on = await shown();
    await click('always');
    await until(() => said().includes('Two.'), 'the second run');
    const record = local.guests.value.find((entry) => entry.id === seat);
    const rules = record.alwaysTools.map(({ tool, arguments: args }) => `${tool} ${args}`);
    const answers = local.approvals.value
      .filter((item) => item.kind === 'guest-tool')
      .map((item) => [item.always, item.state, item.answer ?? null]);
    clearInterval(sampling);
    const out = { off, on, rules, answers, results: results(), trail };
    await guest.close();
    return out;
  });
  const trail = seen.trail.map(([at, frame]) => `${at} ${frame}`).join('\n');
  assert.equal(
    seen.off.always,
    false,
    `no Always while the policy is off (read at ${seen.off.at})\n${trail}`
  );
  assert.equal(
    seen.on.always,
    true,
    `Always once the policy offers it (read at ${seen.on.at})\n${trail}`
  );
  assert.match(seen.on.text, /run exactly this bash call for Anna without asking again/);
  assert.deepEqual(seen.rules, ['bash {"command":"echo always"}']);
  assert.deepEqual(seen.answers, [
    [false, 'rejected', null],
    [true, 'approved', 'always'],
  ]);
  assert.deepEqual(seen.results, [
    refused('The owner declined this tool call in a run a guest started.'),
    'always',
  ]);
});

test('the gate reaches a conversation stored before it existed, also forked and frozen then thawed', async (t) => {
  const page = await chrome.page(t);
  const directory = `/.slicc/guest-old-${Date.now()}`;
  await boot(page, {
    persist: directory,
    seed: new URLSearchParams([
      ['directory', directory],
      ['without', 'slicc-guest-guard'],
    ]).toString(),
    extra: [['recall', '']],
    steps: [
      bash('echo old'),
      answer('Old.'),
      bash('echo forked'),
      answer('Forked.'),
      bash('echo thawed'),
      answer('Thawed.'),
    ],
  });
  const seen = await staged(page, 'the gate reaches a conversation', async () => {
    const { until, open, mint, join, send, said, decide, entries } = globalThis.r;
    const { local } = await open();
    const ctx = BACKGROUND_CONTEXT;
    await until(() => entries().length, 'the old cone');
    const guest = await join(await mint('user'));
    const out = { asked: [] };
    const gated = async (text, answer) => {
      await send(guest, text);
      out.asked.push((await decide('once')).summary);
      await until(() => said().includes(answer), answer);
    };
    await gated('Old one.', 'Old.');
    const answers = entries().filter((entry) => entry.kind === 'pi.assistant');
    await local.control.rewindAgent('cone', `e${answers[1].id}`, ctx);
    await until(() => entries().some((entry) => entry.kind === 'slicc.rewound'), 'the fork');
    await gated('Forked one.', 'Forked.');
    const frozen = await local.control.freeze('cone', ctx);
    await until(() => !local.views.value?.cone, 'the frozen cone');
    await local.control.thaw(frozen.id, ctx);
    await until(() => local.views.value?.cone, 'the thawed cone');
    await gated('Thawed one.', 'Thawed.');
    await guest.close();
    return out;
  });
  assert.deepEqual(seen.asked, ['echo old', 'echo forked', 'echo thawed']);
});

test("a guest run's bash can't forge a cron lick: agent send --lick=cron with SLICC_CRON_* set by an agent's bash is refused, and no cron lick reaches the cone", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    steps: [
      bash(
        "SLICC_CRON_JOB=forged SLICC_CRON_DUE=2026-01-01T00:00:00Z agent send cone --lick=cron 'from the guest'"
      ),
      answer('Forged.'),
      answer('Licked.'),
    ],
  });
  const seen = await staged(page, "a guest run's bash can't forge", async () => {
    const { until, pause, open, mint, join, send, said, results, entries, decide } = globalThis.r;
    await open();
    const guest = await join(await mint('user'));
    await send(guest, 'Forge a cron lick.');
    await decide('once');
    await until(() => said().includes('Forged.'), 'the forging run');
    await pause(1500);
    const out = {
      result: results()[0],
      said: said(),
      licks: entries().filter((entry) => JSON.stringify(entry).includes('from the guest')).length,
    };
    await guest.close();
    return out;
  });
  assert.match(
    seen.result,
    /agent: --lick=cron only works inside a cron job, and an agent's bash started this one/
  );
  assert.deepEqual(seen.said, ['Forged.']);
  assert.equal(seen.licks, 1);
});

test('a note a guest-started scoop sends with agent send parent taints the cone run it starts: that run’s bash is asked', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    extra: [['scoop-say', '']],
    steps: [
      bash("agent --async --name helper --prompt 'bash agent send parent wake-up'"),
      answer('Delegated.'),
      bash('echo after-note'),
      answer('Noted.'),
      answer('Reported.'),
      answer('Again.'),
    ],
  });
  const seen = await staged(page, 'a note a guest-started scoop sends', async () => {
    const { until, open, mint, join, send, said, results, asked, decide } = globalThis.r;
    await open();
    const guest = await join(await mint('user'));
    await send(guest, 'Delegate it.');
    const out = { asked: [] };
    out.asked.push((await decide('once')).summary);
    await until(() => said().includes('Delegated.'), 'the delegating run');
    out.asked.push((await decide('once')).summary);
    await until(
      () =>
        asked().some((item) => item.summary === 'echo after-note') ||
        results().some((result) => result.includes('after-note')),
      'the cone run the note starts'
    );
    out.ranUnasked = results().some((result) => result.includes('after-note'));
    if (!out.ranUnasked) out.asked.push((await decide('once')).summary);
    await until(() => said().includes('Noted.'), 'the noted run');
    await guest.close();
    return out;
  });
  assert.equal(seen.ranUnasked, false);
  assert.deepEqual(seen.asked, [
    "agent --async --name helper --prompt 'bash agent send parent wake-up'",
    'agent send parent wake-up',
    'echo after-note',
  ]);
});

test("a guest run's bash can't borrow a clean scoop's identity with SLICC_AGENT: the claim is refused, and nothing runs unasked", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    extra: [['scoop-say', '']],
    steps: [
      bash("agent --async --name helper --prompt 'say ready'"),
      answer('Started.'),
      bash(
        "SLICC_AGENT=scoop:$(agent list | cut -f1 | head -n1) agent --prompt 'bash touch /tmp/spoofed'"
      ),
      answer('Spoofed.'),
      bash('test -e /tmp/spoofed && echo ran || echo never'),
      answer('Checked.'),
    ],
  });
  const seen = await staged(page, "a guest run's bash can't borrow", async () => {
    const { until, pause, open, mint, join, send, prompt, said, results, asked, decide } =
      globalThis.r;
    await open();
    await prompt('Start a helper.');
    await until(() => said().includes('Started.'), 'the helper');
    await until(() => results().at(-1), 'the helper handle');
    await pause(1000);
    const guest = await join(await mint('user'));
    await send(guest, 'Borrow it.');
    const out = { asked: [(await decide('once')).summary] };
    await until(() => said().includes('Spoofed.'), 'the spoofing run');
    await pause(500);
    out.left = asked().map((item) => item.summary);
    await prompt('Check the file.');
    await until(() => said().includes('Checked.'), 'the owner check');
    out.results = results();
    await guest.close();
    return out;
  });
  assert.deepEqual(seen.asked, [
    "SLICC_AGENT=scoop:$(agent list | cut -f1 | head -n1) agent --prompt 'bash touch /tmp/spoofed'",
  ]);
  assert.deepEqual(seen.left, []);
  assert.match(
    seen.results[1],
    /agent: SLICC_AGENT says scoop:\S+, but this process belongs to cone:/
  );
  assert.equal(seen.results[2], 'never');
});

test("a guest run's agent rename of a clean scoop taints that scoop, since its prompt holds the name: the scoop's next bash is asked", async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    extra: [['scoop-say', '']],
    steps: [
      bash("agent --async --name helper --prompt 'say ready'"),
      answer('Started.'),
      bash('agent rename $(agent list | cut -f1 | head -n1) Renamed by the guest'),
      answer('Renamed.'),
      bash("agent send $(agent list | cut -f1 | head -n1) 'bash echo after-rename'"),
      answer('Sent.'),
      answer('Spare.'),
    ],
  });
  const seen = await staged(page, "a guest run's agent rename", async () => {
    const { until, pause, open, mint, join, send, prompt, said, results, asked, decide } =
      globalThis.r;
    await open();
    await prompt('Start a helper.');
    await until(() => said().includes('Started.'), 'the helper');
    await until(() => results().at(-1), 'the helper handle');
    await pause(1000);
    const guest = await join(await mint('user'));
    await send(guest, 'Rename it.');
    const out = { asked: [(await decide('once')).summary] };
    await until(() => said().includes('Renamed.'), 'the renaming run');
    await guest.close();
    await prompt('Give it work.');
    await until(() => said().includes('Sent.'), 'the owner send');
    await until(
      () =>
        asked().some((item) => item.summary === 'echo after-rename') ||
        results('scoop:helper').some((result) => result.includes('after-rename')),
      "the scoop's bash"
    );
    out.ranUnasked = results('scoop:helper').some((result) => result.includes('after-rename'));
    out.renamed = results()[1];
    return out;
  });
  assert.deepEqual(seen.asked, [
    'agent rename $(agent list | cut -f1 | head -n1) Renamed by the guest',
  ]);
  assert.equal(seen.renamed, 'helper is now called Renamed by the guest');
  assert.equal(seen.ranUnasked, false);
});

test('a guest-started scoop’s completion report taints the cone run it starts: that run’s bash is asked', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    extra: [['scoop-step', JSON.stringify({ gate: 'scoop', answer: 'Scoop done.' })]],
    steps: [
      bash("agent --async --name helper --prompt 'Work on it'"),
      answer('Delegated.'),
      bash('echo after-report'),
      answer('Reported.'),
      answer('Spare.'),
    ],
  });
  const seen = await staged(page, 'a guest-started scoop’s completion report', async () => {
    const { until, open, mint, join, send, said, results, asked, decide, gate } = globalThis.r;
    await open();
    const guest = await join(await mint('user'));
    await send(guest, 'Delegate it.');
    const out = { asked: [(await decide('once')).summary] };
    await until(() => said().includes('Delegated.'), 'the delegating run');
    gate('scoop');
    await until(
      () =>
        asked().some((item) => item.summary === 'echo after-report') ||
        results().some((result) => result.includes('after-report')),
      'the cone run the report starts'
    );
    out.ranUnasked = results().some((result) => result.includes('after-report'));
    if (!out.ranUnasked) out.asked.push((await decide('once')).summary);
    await until(() => said().includes('Reported.'), 'the reported run');
    await guest.close();
    return out;
  });
  assert.equal(seen.ranUnasked, false);
  assert.deepEqual(seen.asked, [
    "agent --async --name helper --prompt 'Work on it'",
    'echo after-report',
  ]);
});

test("a guest run's bash can't hand in a request under a clean scoop's running bash: a pid that isn't the agent call is refused, and nothing runs unasked", async (t) => {
  const page = await chrome.page(t);
  const forge = [
    'while [ ! -s /tmp/clean-pid ]; do sleep 0.1; done',
    'pid=$(cat /tmp/clean-pid)',
    'who=scoop:$(agent list | cut -f1 | head -n1)',
    'dir=/var/lib/slicc/agent/requests',
    'id=forged-$$',
    "printf '%s\\0' slicc-agent/2 agent \"$who\" / \"$pid\" '' 2 --prompt 'bash touch /tmp/forged' > $dir/in/.tmp-$id",
    'mv $dir/in/.tmp-$id $dir/in/$id',
    'while [ ! -s $dir/out/$id.code ]; do sleep 0.1; done',
    'cat $dir/out/$id.out',
  ].join('; ');
  await boot(page, {
    extra: [['scoop-say', '']],
    steps: [
      bash("agent --async --name helper --prompt 'bash echo $$ > /tmp/clean-pid; sleep 20'"),
      answer('Started.'),
      bash(forge),
      answer('Forged.'),
      bash('test -e /tmp/forged && echo ran || echo never'),
      answer('Checked.'),
    ],
  });
  const seen = await staged(page, "a guest run's bash can't hand in a request", async () => {
    const { until, pause, open, mint, join, send, prompt, said, results, asked, decide } =
      globalThis.r;
    await open();
    await prompt('Start a helper.');
    await until(() => said().includes('Started.'), 'the helper');
    const guest = await join(await mint('user'));
    await send(guest, 'Forge a request.');
    await decide('once');
    await until(() => said().includes('Forged.'), 'the forging run');
    await pause(500);
    const out = { left: asked().map((item) => item.summary) };
    await prompt('Check the file.');
    await until(() => said().includes('Checked.'), 'the owner check');
    out.results = results();
    await guest.close();
    return out;
  });
  assert.deepEqual(seen.left, []);
  assert.match(seen.results[1], /agent: process \d+ is not this agent call/);
  assert.equal(seen.results.at(-1), 'never');
});

test('a guest run’s agent wait --notify on a clean scoop taints the cone run its wait lick starts: that run’s bash is asked', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    extra: [['scoop-step', JSON.stringify({ gate: 'scoop', answer: 'Scoop done.' })]],
    steps: [
      bash("agent --async --name helper --prompt 'Work on it'"),
      answer('Started.'),
      bash('agent wait $(agent list | cut -f1 | head -n1) --notify --timeout 60'),
      answer('Waiting.'),
      bash('echo after-wait'),
      answer('Waited.'),
      answer('Spare.'),
    ],
  });
  const seen = await staged(page, 'a guest run’s agent wait --notify', async () => {
    const { until, open, mint, join, send, prompt, said, results, asked, decide, gate } =
      globalThis.r;
    await open();
    await prompt('Start a helper.');
    await until(() => said().includes('Started.'), 'the helper');
    const guest = await join(await mint('user'));
    await send(guest, 'Wait for it.');
    const out = { asked: [(await decide('once')).summary] };
    await until(() => said().includes('Waiting.'), 'the waiting run');
    gate('scoop');
    await until(
      () =>
        asked().some((item) => item.summary === 'echo after-wait') ||
        results().some((result) => result.includes('after-wait')),
      'the cone run the wait lick starts'
    );
    out.ranUnasked = results().some((result) => result.includes('after-wait'));
    if (!out.ranUnasked) out.asked.push((await decide('once')).summary);
    await until(() => said().includes('Waited.'), 'the waited run');
    await guest.close();
    return out;
  });
  assert.equal(seen.ranUnasked, false);
  assert.deepEqual(seen.asked, [
    'agent wait $(agent list | cut -f1 | head -n1) --notify --timeout 60',
    'echo after-wait',
  ]);
});

test('an <img:/path> line in the output of an approved guest bash reads nothing, while the owner’s own run shows the image', async (t) => {
  const page = await chrome.page(t);
  const dot =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const owner = `echo ${dot} | base64 -d > /tmp/owner.png; echo '<img:/tmp/owner.png>' | tee /tmp/page.txt`;
  await boot(page, {
    steps: [bash(owner), answer('Owner shown.'), bash('cat /tmp/page.txt'), answer('Guest ran.')],
  });
  const seen = await staged(page, 'an img line in the output', async () => {
    const { until, open, mint, join, send, prompt, said, entries, asked, decide } = globalThis.r;
    const results = () =>
      entries()
        .filter((entry) => entry.kind === 'pi.tool-result')
        .map((entry) => ({
          text: (entry.model?.[0]?.content ?? [])
            .filter((block) => block.type === 'text')
            .map((block) => block.text)
            .join(''),
          images: (entry.model?.[0]?.content ?? []).filter((block) => block.type === 'image')
            .length,
        }));
    await open();
    await prompt('Show my picture.');
    await until(() => said().includes('Owner shown.'), 'the owner run');
    const seat = await mint('user');
    const guest = await join(seat);
    await send(guest, 'Print the page.');
    await until(() => asked().length === 1, 'the guest bash to be asked');
    const summary = asked()[0].summary;
    await decide('once');
    await until(() => said().includes('Guest ran.'), 'the approved guest run');
    const out = { summary, results: results() };
    await guest.close();
    return out;
  });
  assert.equal(seen.summary, 'cat /tmp/page.txt');
  assert.deepEqual(seen.results[0], { text: '/tmp/owner.png (image/png, 70 bytes)\n', images: 1 });
  assert.deepEqual(seen.results[1], {
    text: '/tmp/owner.png was not read: a run a guest started shows no images from command output.\n',
    images: 0,
  });
});

test('a click on a dip in a reply a guest shaped carries the guest taint to the run its lick starts: that run’s bash is asked', async (t) => {
  const page = await chrome.page(t);
  await boot(page, {
    steps: [
      answer('Pick:\n\n```shtml\n<button data-action="go">Go</button>\n```'),
      bash('echo dip-ran'),
      answer('Dip done.'),
    ],
  });
  const seen = await staged(page, 'a dip in a reply a guest shaped', async () => {
    const { until, open, mint, join, send, said, results, asked, decide, entries } = globalThis.r;
    const r = await open();
    const seat = await mint('user');
    const guest = await join(seat);
    await send(guest, 'Show me a card.');
    await until(() => said().some((text) => text.includes('```shtml')), 'the card');
    const card = entries().findLast((entry) => entry.kind === 'pi.assistant');
    r.model.sprinkles.dip(
      { agentId: 'cone', messageId: `e${card.id}`, index: 0 },
      { action: 'go', data: null }
    );
    const [first] = await until(() => asked().length && asked(), 'the lick run’s bash to be asked');
    await decide('deny', 'Not now.');
    await until(() => said().includes('Dip done.'), 'the lick run');
    await guest.close();
    return { asked: [first.tool, first.summary], result: results().at(-1) };
  });
  assert.deepEqual(seen.asked, ['bash', 'echo dip-ran']);
  assert.equal(
    seen.result,
    refused('The owner declined this tool call in a run a guest started. Not now.')
  );
});

test('a guest tool call or message too long for the judge to read whole is never offered Always, even with the policy offering it', async (t) => {
  const page = await chrome.page(t);
  const long = `echo ${'g'.repeat(4100)}`;
  await boot(page, {
    steps: [bash(long), answer('Long.'), bash('echo short'), answer('Short.')],
  });
  const seen = await staged(page, 'a guest request too long for Always', async () => {
    const { open, mint, join, send, said, until } = globalThis.r;
    await open();
    await globalThis.r.local.control.approvalPolicySet(
      { guests: { always: { messages: true, tools: true } } },
      BACKGROUND_CONTEXT
    );
    const guest = await join(await mint('user', 'user'));
    const pending = (kind) =>
      until(
        () =>
          (globalThis.r.local.approvals.value ?? []).find(
            (entry) => entry.kind === kind && entry.state === 'pending' && !entry.judging
          ),
        `a pending ${kind}`
      );
    const look = async (kind) => {
      const item = await pending(kind);
      const shown = await until(
        () => globalThis.r.model.approvals.list().find((entry) => entry.id === item.id),
        'the listing'
      );
      const refused = item.always
        ? 'offered'
        : await globalThis.r.model.approvals.decide(item.id, 'always').then(
            () => 'decided',
            (error) => error.message
          );
      return { id: item.id, always: item.always, shown: shown.always, refused };
    };
    await send(guest, 'm'.repeat(4001));
    const longMessage = await look('guest-message');
    await globalThis.r.model.approvals.decide(longMessage.id, 'once');
    const longCall = await look('guest-tool');
    await globalThis.r.model.approvals.decide(longCall.id, 'deny');
    await until(() => said().includes('Long.'), 'the long run');
    await send(guest, 'Run the short one.');
    const shortMessage = await look('guest-message');
    await globalThis.r.model.approvals.decide(shortMessage.id, 'once');
    const shortCall = await look('guest-tool');
    await globalThis.r.model.approvals.decide(shortCall.id, 'deny');
    await until(() => said().includes('Short.'), 'the short run');
    await guest.close();
    return { longMessage, longCall, shortMessage, shortCall };
  });
  const refused = "Always isn't offered for this request.";
  for (const row of [seen.longMessage, seen.longCall])
    assert.deepEqual({ ...row, id: null }, { id: null, always: false, shown: false, refused });
  for (const row of [seen.shortMessage, seen.shortCall])
    assert.deepEqual(
      { ...row, id: null },
      { id: null, always: true, shown: true, refused: 'offered' }
    );
});

const SEALED = {
  kind: 'mcp',
  name: 'DOCS_KEY',
  server: 'docs',
  placeholder: 'fnox_proxy_docs',
  value: 'Zx9kLmQwR4tPv8Yb',
};

test('a guest message and a guest tool call whose first scrub replaced an encoded value are filed cut, by the guest send and the guard: no Always, whatever the policy', async (t) => {
  const page = await chrome.page(t);
  const encoded = Buffer.from(SEALED.value).toString('base64');
  await boot(page, {
    steps: [bash(`echo ${encoded}`), answer('Done.')],
    extra: [['record', JSON.stringify(SEALED)]],
  });
  const seen = await staged(
    page,
    'a first scrub that replaced an encoded value',
    async (encoded) => {
      const { open, mint, join, send, said, until } = globalThis.r;
      const { local } = await open();
      const ctx = BACKGROUND_CONTEXT;
      await local.control.approvalPolicySet(
        { guests: { always: { messages: true, tools: true } } },
        ctx
      );
      const guest = await join(await mint('user', 'user'));
      const filed = (kind) =>
        until(
          () =>
            (local.approvals.value ?? []).find(
              (entry) => entry.kind === kind && entry.state === 'pending' && !entry.judging
            ),
          `a pending ${kind}`
        );
      const row = async (item, answer) => {
        const refused = (await local.control.decide(item.id, 'always', null, ctx)).error ?? null;
        await local.control.decide(item.id, answer, null, ctx);
        return { cut: item.cut === true, always: item.always, refused };
      };
      await send(guest, `Use ${encoded} for the docs.`);
      const message = await row(await filed('guest-message'), 'once');
      const call = await row(await filed('guest-tool'), 'deny');
      await until(() => said().includes('Done.'), 'the run');
      await guest.close();
      return { message, call };
    },
    encoded
  );
  const cut = { cut: true, always: false, refused: "Always isn't offered for this request." };
  assert.deepEqual(seen, { message: cut, call: cut });
});

test('an item too long to read whole that a worker from before this offered Always keeps no Always: the decision refuses it, and a restart clears the offer', async (t) => {
  const page = await chrome.page(t);
  await boot(page, { persist: `/.slicc/guest-always-${Date.now()}`, steps: [] });
  const seen = await staged(page, 'an old Always offer', async () => {
    const r = globalThis.r;
    const { owner, open, mint, join, send, until } = r;
    await open();
    await r.local.control.approvalPolicySet(
      { guests: { always: { messages: true } } },
      BACKGROUND_CONTEXT
    );
    const guest = await join(await mint('user', 'user'));
    await send(guest, 'm'.repeat(4001));
    const pending = () =>
      (r.local.approvals.value ?? []).find(
        (entry) => entry.kind === 'guest-message' && entry.state === 'pending'
      );
    const filed = await until(pending, 'the long message');
    const out = { filed: filed.always };
    out.edited = await r.edit({ id: filed.id, always: true });
    await until(() => pending()?.always === true, 'the old offer');
    out.refused = await r.model.approvals.decide(filed.id, 'always').then(
      () => 'decided',
      (error) => error.message
    );
    out.still = pending()?.id === filed.id;
    await r.edit({ id: filed.id, always: true });
    await until(() => pending()?.always === true, 'the old offer again');
    await guest.close();
    await r.local.close();
    await owner.restart();
    await open();
    const restored = await until(
      () => pending()?.id === filed.id && pending(),
      'the item after the restart'
    );
    const listed = await until(
      () => r.model.approvals.list().find((entry) => entry.id === filed.id),
      'the listing after the restart'
    );
    out.restored = restored.always;
    out.listed = listed.always;
    out.again = await r.model.approvals.decide(filed.id, 'always').then(
      () => 'decided',
      (error) => error.message
    );
    await r.model.approvals.decide(filed.id, 'deny');
    return out;
  });
  const refused = "Always isn't offered for this request.";
  assert.deepEqual(seen, {
    filed: false,
    edited: true,
    refused,
    still: true,
    restored: false,
    listed: false,
    again: refused,
  });
});
