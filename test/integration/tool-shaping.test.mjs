import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const DOT =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const call = (name, args) => ({ tool: { name, args } });

test('tool results tell the model more: argument aliases, milliseconds as seconds, loud missing arguments, collapsed progress bars, the start and end of long output, edit diffs, write sizes and named images', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const steps = [
    call('bash', { cmd: 'echo aliased', timeoutSeconds: 30 }),
    call('bash', { comand: 'echo typo' }),
    call('bash', { command: "printf '10%%\\r50%%\\r100%%\\ndone\\n'" }),
    call('bash', { command: 'seq 1 3000' }),
    call('write', { file_path: '/tmp/notes.txt', contents: 'one\ntwo\nthree\n' }),
    call('edit', { path: '/tmp/notes.txt', old_string: 'two', new_string: 'TWO' }),
    call('read', { path: '/tmp/dot.png' }),
    call('bash', { script: 'echo started; sleep 5', timeoutMs: 1000 }),
    { answer: 'Done.' },
  ];
  const seen = await staged(
    page,
    'tool results tell the model more',
    async (steps, dot) => {
      const { bootKernel } = await import('/kernel.js');
      const { attachKernel } = await import(
        '/node_modules/@ai-ecoverse/slicc-kernel/dist/index.js'
      );
      await import('/dist-test/page.js');
      const kernel = await bootKernel();
      const client = await attachKernel(await kernel.connect());
      await client.fs.writeFile(
        '/tmp/dot.png',
        Uint8Array.from(atob(dot), (char) => char.charCodeAt(0))
      );
      let worker;
      const params = new URLSearchParams(steps.map((step) => ['step', JSON.stringify(step)]));
      const owner = await startTracked({
        worker: () => {
          worker = new Worker(`/dist-test/main-worker.js?${params}`, { type: 'module' });
          return worker;
        },
        kernel: { connect: () => kernel.connect() },
      });
      const connection = await owner.connect();
      const model = createAgentModel(connection, { storage: localStorage });
      await model.agent.ready();
      await model.agent.send('cone', 'Use the tools.');
      await when(
        [changed, every(100)],
        () =>
          model.agent
            .messages('cone')
            .some((message) => message.parts?.some((part) => part.text === 'Done.')),
        'the answer'
      );
      const requests = await new Promise((resolve) => {
        const channel = new MessageChannel();
        channel.port1.onmessage = ({ data }) => resolve(data.map((text) => JSON.parse(text)));
        worker.postMessage({ requests: channel.port2 }, [channel.port2]);
      });
      const results = requests
        .at(-1)
        .messages.filter((message) => message.role === 'toolResult')
        .map((message) => ({
          error: message.isError,
          text: message.content
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('\n'),
          kinds: message.content.map((part) => part.type),
        }));
      const written = new TextDecoder().decode(await client.fs.readFile('/tmp/notes.txt'));
      await owner.release();
      return { results, written };
    },
    steps,
    DOT
  );
  const [aliased, typo, progress, long, write, edit, read, millis] = seen.results;
  assert.equal(aliased.error, false);
  assert.equal(aliased.text, 'aliased\n');
  assert.equal(typo.error, true);
  assert.match(typo.text, /Validation failed for tool "bash"/);
  assert.match(
    typo.text,
    /\nbash takes: command \(string, required\), timeout \(number, optional\); this call gave comand\./
  );
  assert.equal(progress.text, '100%\ndone\n');
  const spill = /\[info\] Full output: (\S+)/.exec(long.text)?.[1];
  assert.ok(spill, long.text.slice(-300));
  const note = `[… lines 667–1667 of 3000 omitted (4.6KB); sed -n '667,1667p' ${spill} prints them …]`;
  assert.ok(long.text.startsWith('1\n2\n3\n'));
  assert.ok(long.text.includes(`\n666\n${note}\n1668\n`), long.text.slice(2600, 2900));
  assert.match(
    long.text,
    /\n3000\n\n?<harness>\n\[info\] Full output: \S+\n\[warn\] Output truncated to its start and end\n<\/harness>$/
  );
  assert.equal(write.text, 'Wrote /tmp/notes.txt (3 lines, 14 bytes).');
  assert.match(
    edit.text,
    /^Edited \/tmp\/notes\.txt \(1 replacement\)\. Changed lines \(- old, \+ new\):\n[\s\S]*-2 two\n\+2 TWO/
  );
  assert.equal(seen.written, 'one\nTWO\nthree\n');
  assert.deepEqual(read.kinds.slice(0, 2), ['text', 'image']);
  assert.match(read.text, /^\/tmp\/dot\.png \(image\/png, 70 bytes\)/);
  assert.equal(millis.error, true);
  assert.match(
    millis.text,
    /^started\n\n?<harness>\n\[error\] Command timed out after 1 seconds\n/
  );
});

test('a partial line shows live before the command ends, a later frame gets its own live line, and the result and a timed-out meter keep the last frame', async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  const steps = [
    call('bash', {
      command:
        "printf 'Downloading...'; sleep 2; printf ' done\\n50%%'; sleep 2; printf '\\r100%%'; sleep 2; printf '\\n'",
    }),
    call('bash', {
      command: 'for i in 1 2; do printf "\\r$i/3"; sleep 1; done; sleep 100',
      timeout: 2.5,
    }),
    { answer: 'Done.' },
  ];
  const seen = await staged(
    page,
    'a partial line shows live',
    async (steps) => {
      const { bootKernel } = await import('/kernel.js');
      await import('/dist-test/page.js');
      const kernel = await bootKernel();
      const params = new URLSearchParams(steps.map((step) => ['step', JSON.stringify(step)]));
      const owner = await startTracked({
        worker: () => new Worker(`/dist-test/main-worker.js?${params}`, { type: 'module' }),
        kernel: { connect: () => kernel.connect() },
      });
      const connection = await owner.connect();
      const live = new Set();
      const watching = setInterval(() => {
        for (const slot of connection.transcript.value?.docs?.['pi.live']?.tools ?? [])
          if (typeof slot.output === 'string') live.add(slot.output);
      }, 20);
      await connection.prompt('Download it.');
      clearInterval(watching);
      const result = connection.transcript.value.entries
        .filter((entry) => entry.kind === 'pi.tool-result')
        .map((entry) => entry.model[0].content.map((part) => part.text ?? '').join(''));
      await owner.release();
      return { live: [...live], result };
    },
    steps
  );
  assert.ok(
    seen.live.some((text) => text === 'Downloading...'),
    JSON.stringify(seen.live)
  );
  assert.ok(
    seen.live.some((text) => text === 'Downloading... done\n50%'),
    JSON.stringify(seen.live)
  );
  assert.ok(
    seen.live.some((text) => text === 'Downloading... done\n50%\n100%'),
    JSON.stringify(seen.live)
  );
  assert.equal(seen.result[0], 'Downloading... done\n100%\n');
  assert.match(
    seen.result[1],
    /^2\/3<harness>\n\[error\] Command timed out after 2\.5 seconds\n<\/harness>$/
  );
});
