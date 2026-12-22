import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const INSTALL =
  'Install tools with `cd ~ && pnpm add -g <package>` (there is no ipk; `@ai-ecoverse/slicc-man` adds man and apropos); /etc/slicc/optional.json lists the tested packages and their commands. Run global installs (`npm i -g` too), `pnpm dlx`, `pnpm create` and `npm create` from the home directory, not inside a project folder.';
const INSTALL_MAN =
  'Install tools with `cd ~ && pnpm add -g <package>` (there is no ipk); /etc/slicc/optional.json lists the tested packages and their commands. Run global installs (`npm i -g` too), `pnpm dlx`, `pnpm create` and `npm create` from the home directory, not inside a project folder. `apropos <keyword>` finds a command, and `man <command>` documents it.';
const UPSKILL =
  "Skills and Agent Plugins install with `upskill <owner/repo> --all`, `--skill <name>` or `--plugin <name>` (`--list` first; `upskill search <query>` searches skill registries). A plugin's MCP servers stay off in Settings › MCP servers until the user turns them on.";

const systemWith = async (page, commands) => {
  await page.goto('/');
  return staged(
    page,
    `the system section with ${commands.join(' and ') || 'neither'}`,
    async (names) => {
      const { bootKernel } = await import('/kernel.js');
      await import('/dist-test/page.js');
      const kernel = await bootKernel();
      const { attachKernel } = await import(
        '/node_modules/@ai-ecoverse/slicc-kernel/dist/index.js'
      );
      const client = await attachKernel(await kernel.connect());
      let pnpm = '';
      const probe = await client.spawn(['bash', '-c', 'printf %s "$PNPM_HOME"'], {
        cwd: '/',
        onStdout: (bytes) => {
          pnpm += new TextDecoder().decode(bytes);
        },
      });
      await probe.exited;
      const bin = `${pnpm || '/home/.local/share/pnpm'}/bin`;
      await client.fs.mkdir(bin, { recursive: true });
      for (const name of names) {
        await client.fs.writeFile(`${bin}/${name}`, `#!/bin/bash\necho ${name}\n`);
        const chmod = await client.spawn(['chmod', '+x', `${bin}/${name}`], { cwd: '/' });
        await chmod.exited;
      }
      let worker;
      const owner = await startTracked({
        worker: () =>
          (worker = new Worker('/dist-test/main-worker.js?answer=Hi.', { type: 'module' })),
        kernel: { connect: () => kernel.connect() },
      });
      const connection = await owner.connect();
      await connection.prompt('Hello?');
      const requests = await new Promise((resolve) => {
        const channel = new MessageChannel();
        channel.port1.onmessage = ({ data }) => resolve(data);
        worker.postMessage({ requests: channel.port2 }, [channel.port2]);
      });
      await owner.release();
      return JSON.parse(requests[0]).messages[0].sections.system;
    },
    commands
  );
};

const lines = (system) =>
  system.split('\n').filter((line) => /^(Install tools|Skills and Agent Plugins)/.test(line));

test('without upskill or apropos, the system section says to install from the home directory and that slicc-man adds man and apropos, and nothing about upskill', async (t) => {
  const system = await systemWith(await chrome.page(t), []);
  assert.match(system, /You run in SLICC, with slicc-agent /);
  assert.deepEqual(lines(system), [INSTALL]);
  assert.doesNotMatch(system, /upskill|`man <command>`/);
});

test('with apropos, the system section says how to find and read a command, and drops the slicc-man hint', async (t) => {
  const system = await systemWith(await chrome.page(t), ['apropos']);
  assert.deepEqual(lines(system), [INSTALL_MAN]);
  assert.doesNotMatch(system, /slicc-man|upskill/);
});

test('with upskill, the system section says how to find and install skills and Agent Plugins, and that their MCP servers start off', async (t) => {
  const system = await systemWith(await chrome.page(t), ['upskill']);
  assert.deepEqual(lines(system), [INSTALL, UPSKILL]);
});

test('with upskill and apropos, the system section has both lines and no slicc-man hint', async (t) => {
  const system = await systemWith(await chrome.page(t), ['upskill', 'apropos']);
  assert.deepEqual(lines(system), [INSTALL_MAN, UPSKILL]);
  assert.doesNotMatch(system, /slicc-man/);
});
