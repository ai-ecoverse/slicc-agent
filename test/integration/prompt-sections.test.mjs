import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, test } from 'node:test';
import { launch, staged } from './chrome.mjs';

const chrome = await launch();
after(() => chrome.close());

const PINNED = new URL('./fixtures/prompt-sections.json', import.meta.url);
const skill = (name, about, more = '') =>
  `---\\nname: ${name}\\ndescription: ${about}${more}\\n---\\nRun run.sh.\\n`;
const put = (path, text) => `mkdir -p "$(dirname ${path})"; printf -- '${text}' > ${path}`;
const many = (folder) =>
  `mkdir -p ${folder}; for n in $(seq 1 505); do echo $n > ${folder}/$n; done`;
const S = '~/.pi/agent/skills';

const HOME = [
  put('~/rules.md', '\\xef\\xbb\\xbfHome rules.\\r\\nUmlaut \\xc3\\xa4, broken \\xff.\\n'),
  'ln -s ~/rules.md ~/AGENTS.md',
  put('~/CLAUDE.md', 'Not used.'),
  put(`${S}/plain/SKILL.md`, skill('plain', 'Plain & <simple>.')),
  put(`${S}/plain/run.sh`, 'echo hi'),
  'ln -s ~/none ~/.pi/agent/skills/plain/dangling',
  'ln -s ~/.pi/agent/skills/plain ~/.pi/agent/skills/plain/loop',
  put('~/work/linked/SKILL.md', skill('linked', 'Behind a link.')),
  `ln -s ~/work/linked ${S}/linked`,
  put('~/work/main.md', skill('filelink', 'A linked file.')),
  `mkdir -p ${S}/filelink; ln -s ~/work/main.md ${S}/filelink/SKILL.md`,
  put(`${S}/marked/SKILL.md`, `\\xef\\xbb\\xbf${skill('marked', 'With a byte order mark.')}`),
  put(`${S}/cloned/SKILL.md`, skill('cloned', 'Cloned with git.')),
  many(`${S}/cloned/.git`),
  put(`${S}/wide/SKILL.md`, skill('wide', 'Many files.')),
  many(`${S}/wide/Assets`),
  put(`${S}/single.md`, skill('single', 'One file.')),
  put(`${S}/hidden/SKILL.md`, skill('hidden', 'By command.', '\\ndisable-model-invocation: true')),
  put(`${S}/nameless/SKILL.md`, 'No frontmatter.'),
  put('~/.agents/skills/plain/SKILL.md', skill('plain', 'A second plain.')),
  put('~/.agents/plugins/tools/.claude-plugin/plugin.json', '{"name":"tools"}'),
  put('~/.agents/plugins/tools/skills/plugged/SKILL.md', skill('plugged', 'From a plugin.')),
  put('~/.pi/agent-memory/notes/MEMORY.md', '## Notes\\n\\n### One\\n\\nProject note.\\n'),
].join('; ');

const ROOT = [
  put('/home/AGENTS.md', 'Everyone rules.\\n'),
  put(
    '/etc/slicc/agent/agents/noter.md',
    '---\\nname: noter\\ndescription: Takes notes\\nmemory:\\n  scope: project\\n  path: notes\\n---\\nTake notes.\\n'
  ),
].join('; ');

const sectionsOf = async (t) => {
  const page = await chrome.page(t);
  await page.goto('/');
  return staged(
    page,
    'the prompts',
    async ({ home, root }) => {
      const { bootKernel } = await import('/kernel.js');
      await import('/dist-test/page.js');
      const kernel = await bootKernel({}, { users: 'enforce' });
      const tag = JSON.stringify({ kind: 'user', where: 'terminal:1' });
      const run = async (command, options) => {
        const ran = await kernel.run(['bash', '-c', command], options);
        if (ran.status) throw new Error(`${command.slice(0, 80)}: ${ran.stdout}${ran.stderr}`);
        return ran.stdout;
      };
      await kernel.users.add({ name: 'cone', groups: ['sudo'] });
      await run(root, {});
      await run(home, { user: 'cone', tag });
      const steps = Array(12)
        .fill({ answer: 'Noted.' })
        .map((step) => ['step', JSON.stringify(step)]);
      const query = new URLSearchParams(steps);
      const owner = await startTracked({
        worker: () => new Worker(`/dist-test/main-worker.js?${query}`, { type: 'module' }),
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
      const until = (check, what) => when([changed, every(100)], check, what);
      const local = await owner.connect();
      const model = createAgentModel(local);
      await model.agent.ready();
      const views = () => local.views.value ?? {};
      const sections = (id) => {
        const all = {};
        for (const { kind, model } of views()[id]?.entries ?? [])
          if (kind === 'pi.system') Object.assign(all, model?.[0]?.sections ?? {});
        return all;
      };
      const kept = (id) => {
        const { project_context, skills, memory } = sections(id);
        const listed = JSON.stringify(skills ?? null).match(/<skill [\s\S]*?<\/skill>/g) ?? [];
        return {
          project_context: project_context ?? null,
          skills: listed.filter((line) => line.includes('location=\\"/home/')),
          memory: memory ?? null,
        };
      };
      const ready = (id) => until(() => 'project_context' in sections(id), id);
      await model.agent.send(model.agent.active(), 'Hello.');
      await ready('cone');
      await run('cd ~; agent --async --name noter --agent noter --prompt Hello.', {
        user: 'cone',
        tag,
      });
      await ready('scoop:noter');
      await run('gelatiere init', {});
      await run('agent send scoop:gelatiere "Run a pass."', {});
      const scoop = await until(
        () =>
          Object.keys(views()).find(
            (id) => id.includes('gelatiere') && 'project_context' in sections(id)
          ),
        'the gelatiere'
      );
      const out = { cone: kept('cone'), noter: kept('scoop:noter'), gelatiere: kept(scoop) };
      await local.close();
      await owner.release();
      return out;
    },
    { home: HOME, root: ROOT }
  );
};

test('without a guest, the context files, skills and role memory in the prompt are the same, byte for byte, as in 10.6.6', async (t) => {
  const seen = await sectionsOf(t);
  if (process.env.PROMPT_SECTIONS) console.log(`SECTIONS ${JSON.stringify(seen)}`);
  assert.deepEqual(seen, JSON.parse(await readFile(PINNED, 'utf8')));
});
