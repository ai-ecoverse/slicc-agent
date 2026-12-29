# slicc-agent

SLICC's agent core: the part of [SLICC](https://www.sliccy.ai) that talks to models, runs tools and remembers every conversation. It is built on pi's [durable](https://github.com/earendil-works/pi/tree/main/packages/durable) harness and runs in a dedicated web worker in SLICC, next to [slicc-kernel](https://github.com/ai-ecoverse/slicc-kernel), which gives it bash and files, and [slicc-spectrum](https://github.com/ai-ecoverse/slicc-spectrum), which draws its chat, settings and panels. [slicc-bios](https://github.com/ai-ecoverse/slicc-bios) installs and starts it.

## Why it exists

SLICC runs a whole agent in a browser tab, so the agent has to survive reloads, crashes and upgrades, be shared safely with other tabs, devices and guests, and never see the secrets it uses. pi durable supplies the durable harness; this package adds cones and their helper scoops, tools on the kernel, events (*licks*), memory, sharing, approvals, and secrets kept in [slicc-vault](https://github.com/ai-ecoverse/slicc-vault).

## Install

```sh
npm install @ai-ecoverse/slicc-agent
```

The package is ESM with no dependencies of its own: the agent's modules are one file per source file in `dist/`, and everything they import from npm is bundled into `dist/vendor/`, with its licenses in `dist/THIRD-PARTY-NOTICES.txt`. So installing it writes a few hundred files. It needs a browser with dedicated workers, OPFS and Web Locks; developing it needs Node 24 or later. `@ai-ecoverse/slicc-kernel` (`>=1.172.2 <2`) is a peer dependency (see [The kernel](#the-kernel)), and `@ai-ecoverse/slicc-spectrum` (`^2.29.0`) an optional one, for types only.

| Entry point | What it is |
|---|---|
| `@ai-ecoverse/slicc-agent` | the worker side: `openAgent`, storage, `hostAgent`, `serveConnections`, the kernel environment |
| `@ai-ecoverse/slicc-agent/page` | the page side, without the agent's runtime: `startAgent`, `connectAgent`, `connectGuest`, `remoteControl` |
| `@ai-ecoverse/slicc-agent/spectrum` | `createAgentModel`, which turns a connection into slicc-spectrum's ports |
| `@ai-ecoverse/slicc-agent/agent-worker` | the complete worker SLICC starts |
| `@ai-ecoverse/slicc-agent/testing` | a raw link client for refusal tests |

These entries and their types change only additively within a major version.

## Quick start

Start the complete worker from the page, attach it to the page's kernel, and show it in `<slicc-app>`:

```js
import { startAgent } from '@ai-ecoverse/slicc-agent/page';
import { createAgentModel } from '@ai-ecoverse/slicc-agent/spectrum';

const owner = await startAgent({
  worker: () => new Worker(new URL('@ai-ecoverse/slicc-agent/agent-worker', import.meta.url), { type: 'module' }),
  kernel: { connect: () => kernel.connect() },
});
const agent = await owner.connect();
app.model = { ...createKernelModel({ kernel, root }), ...createAgentModel(agent, { storage: localStorage }) };
await agent.prompt('What is in /home?');
```

One tab at a time owns the worker (a Web Lock); other tabs and devices follow it through `owner.port()` and `connectAgent()`. To build your own worker instead, see [Use](#use).

## What you can rely on

- **Secrets never reach the worker or a model.** The agent sees placeholders, and every text that could reach a model or a device is scrubbed through the vault first, or held while the vault is unreachable. See [Credentials](#credentials).
- **Seats decide powers.** A link's seat comes from the page that opened it, never from the client. View-only followers watch and answer approvals but can't drive; guests see one cone and can propose messages. See [Guest seats](#guest-seats).
- **Guest work is reviewed and kept apart.** Every tool call in a run a guest started works in a folder of the guest's own. What it does there runs without asking if the owner allowed that; everything else, nested calls included, waits for a review. Revoking a seat withdraws its pending work and stops its programs.
- **Approvals have one authority.** The first decision wins, the judge never approves without a verdict, and sudo goes to a person by default. See [Approvals](#approvals).
- **Scoops are confined by the kernel** only when kernel users are `enforce`, and are told so otherwise.
- **Nothing third-party starts on its own.** Plugin MCP servers start off, and pi extensions load only after the owner approves their exact code.
- **The network is fenced.** Cookies travel only on requests that ask for them, MCP never reaches the page's own origin, and SLICC's own pages are off limits to the browser tools.
- **The profile marker.** Before pi durable opens the session pool, every open writes `<directory>-profile.json` next to it (`/.slicc/agent-profile.json` by default) with `durableSchema` and an integer `profile` (10.x writes 1; a missing one counts as 0). Neither is ever lowered. The marker travels with its pool, so whatever copies a pool must copy it too. A host refuses an agent whose `profile` is lower.
- **Upgrades are one-way.** Each pi durable upgrade that changes the session database can't be rolled back. See [Upgrading pi durable](#upgrading-pi-durable).

## Where to go next

| You want to | Go to |
|---|---|
| boot SLICC, install packages, see the Approvals panel | [slicc-bios](https://github.com/ai-ecoverse/slicc-bios) |
| understand processes, users, sudo and the transport | [slicc-kernel](https://github.com/ai-ecoverse/slicc-kernel) |
| change the chat, settings or panels | [slicc-spectrum](https://github.com/ai-ecoverse/slicc-spectrum) |
| know how secrets are sealed and filled | [slicc-vault](https://github.com/ai-ecoverse/slicc-vault) |
| drive SLICC from a terminal | [slicc-cli](https://github.com/ai-ecoverse/slicc-cli) |
| let agents use your browser | [slicc-cdp](https://github.com/ai-ecoverse/slicc-cdp) and [slicc-extension](https://github.com/ai-ecoverse/slicc-extension) |
| work on this package | [Develop](#develop) |

## Use

To build your own worker, open the agent there and serve it to the page, which then calls `startAgent({ worker })` as above:

```js
import { hostAgent, openAgent, openOpfsSqliteStorage, serveConnections } from '@ai-ecoverse/slicc-agent';

const storage = await openOpfsSqliteStorage();
serveConnections(self, openAgent({ models, model, storage }).then((agent) => hostAgent(agent)));
```

`openAgent` resumes whatever a previous worker left unfinished; `openOpfsSqliteStorage()` keeps the session in wasm SQLite in OPFS. On the page, `restart()` replaces the worker and `release()` stops it. If the worker ends on its own, `owner.worker` says `{ gone: true }`, the chat shows the running call as cancelled and asks to reload the page, and links for other devices close; `restart()` starts it again. `owner.port()` hands out a link for another tab or device, opened there with `connectAgent(port)`: `port({ readOnly: true })` for a view-only follower, `port({ guest })` for a [guest seat](#guest-seats), and `port({ pages: false, guestFiles: true })` for another browser of the owner's that may accept a guest's files. An agent that speaks another link version refuses it, and the page says to update both SLICCs.

### Bash and files on slicc-kernel

The page owns the one kernel and the worker attaches to it (pass `kernel: { connect }` to `startAgent`), so a terminal's `ps` and `kill` reach what the agent started; `kill -- -<pgid>` stops a whole scoop.

**Kernel users.** Give the kernel source `users`, `groups` and `supports` too, and each cone (`cone`, `cone-2`, …, in `sudo`) and scoop (`scoop-<handle>`, in its cone's group) works as its own kernel user. A guest works as `guest-<id>` (see [Guest seats](#guest-seats)). A cone reads its scoops' work; a scoop reads only what its cone shares (`chmod g+r`). Only `users: 'enforce'` confines a scoop. Shared configuration (settings, `mcp.json`, `AGENTS.md`, prompts, roles) is in `/etc/slicc/agent/`, which only root writes.

**Images from command output.** A stdout line that is exactly `<img:/absolute/path>` makes `bash` attach that PNG, JPEG, GIF or WebP to its result, read with the agent's own permissions, at most 4 per command. [slicc-capture](https://github.com/ai-ecoverse/slicc-capture) and [slicc-open](https://github.com/ai-ecoverse/slicc-open) print such lines. Runs a guest started never honour them.

**What the tools tell the model.** Long `bash` output keeps its start and its end (2,000 lines or 50 KB in all, a third from the start), with the dropped lines named and the full output saved to a file, and a progress bar keeps only its last frame. `edit` returns the changed lines, `write` what it wrote, and a `read` image comes with its path. Argument names other agents use (`file_path`, `old_string`, `cmd`, `timeoutSeconds`, …) work, and a call with wrong arguments also lists the arguments the tool takes. These changes follow [the Harness Leaderboard's trajectory findings](https://huggingface.co/blog/harness-hub/introducing-oppi-a-pi-plugin-optimized-for-the-har).

### The worker SLICC starts

`@ai-ecoverse/slicc-agent/agent-worker` is the complete worker; `runAgentWorker(self, options)` lets you replace its parts. It routes cross-origin requests through the kernel's transport (a linked `slicc`, the extension or the page's fetch) and opens the credentials and the session.

**Providers** in Settings › Accounts: AWS Bedrock (the default), Adobe, every provider pi-ai ships (Anthropic, OpenAI, Gemini, Google Vertex AI with a Google Cloud API key, Mistral, OpenRouter, Radius and more), Azure, sign-ins (xAI, Kimi For Coding, ChatGPT, GitHub Copilot, and OpenRouter, which mints a key for SLICC and needs SLICC's vault 1.33.0 or later), and `local`, any OpenAI-compatible server (Ollama, LM Studio, llama.cpp, vLLM, [slicc-ortllama](https://github.com/ai-ecoverse/slicc-ortllama)), on plain `http:` only on loopback, private networks and the tailnet. Providers that don't answer a browser need a linked `slicc` or the extension; Settings says so.

### In slicc-spectrum

`createAgentModel(connection, { storage })` gives slicc-spectrum its ports: chat, settings, approvals, memory, monitor, freezer, changes, guests' files and sprinkles. Attachments reach the model as images, text or files saved in `uploads/`.

### Cones and scoops

A **cone** is a top-level agent you talk to; a **scoop** is a helper with its own conversation and folder. A scoop outlives Stop in its cone; `agent stop` or Drop ends it. One script, installed in `/usr/local/bin` under several names, works in any bash:

| Command | Does |
|---|---|
| `agent --prompt "<task>"` | runs a scoop and prints its answer |
| `agent --async --prompt "<task>"` | starts a persistent scoop (cones only); `list`, `status`, `wait`, `send`, `stop` manage it |
| `agent send <cone> "<message>"` | messages another cone that shares a group with yours |
| `models`, `models use <provider/model>` | lists models, switches the caller's model |
| `panel`, `freezer`, `memory`, `gelatiere` | see [Panels](#panels), [The freezer](#the-freezer), [Memory](#memory) |

Options include `--agent <role>`, `--model <provider/model>`, `--thinking <level>`, `--tools <a,b>` and `--read-only <paths>`; each command has `--help`. A request, with what it reads from stdin, can have up to 16 MB. **Roles** are pi agent files (Markdown with `name`, `description`, `tools`, `model`, … frontmatter); `agent list --agents` lists them, built-ins (`scout`, `worker`, `reviewer`, `oracle`, `delegate`) included. `tools` is the list of what a role may use. A role whose list SLICC can't read, or that has `Tools`, `tool` or `disallowedTools`, is left out, also in place of a built-in one of the same name; starting it says why.

### Licks

A lick is an event from outside the conversation (a file change, a schedule, a webhook, a reload, an upgrade) that reaches a cone as a steering input: an idle cone starts a run, a busy one sees it after the current tool round. Bursts merge, the agent's own file changes never lick it, and the model is told lick text isn't the user's.

Watches and webhooks are files in each cone's `~/.slicc`, picked up on save. Names are 1–64 of `a-z 0-9 . _ -`; a target is `cone` or `scoop:<handle>`. A malformed file or line is one `warn` lick and is ignored until fixed.

| File | Holds |
|---|---|
| `~/.slicc/watches/<name>.json` | `{ "path": "~/notes", "glob": "**/*.md", "target": "cone", "message": "…", "debounce": 500 }` |
| `~/.slicc/webhooks/<name>.json` | `{ "target": "cone", "message": "…" }`; a process delivers with `agent send cone --lick=webhook --source <name> (<message> \| --file <path> \| -)` |

Either may add `"triage": "<which events the agent should see>"`; a classifier then drops events that clearly don't match. **Schedules** are the kernel's crontab (`crontab -`); a job that runs `agent send … --lick=cron` comes back as a cron lick:

```
# name: standup
*/15 9-17 * * mon-fri  agent send cone --lick=cron "Summarize what changed in ~/notes"
```

An older `~/.slicc/crontab` (`<schedule> <name> [<target>] [<message>]` per line) is moved into the kernel crontab at start and kept as `~/.slicc/crontab.migrated`.

### Skills and prompt templates

A **skill** is a folder with a `SKILL.md` whose frontmatter has a `name` (lowercase letters, digits and single hyphens, at most 64 characters; the folder name if missing) and a required `description` (at most 1,024 characters). Skills are found in this order, the first of a name winning: the agent's own `~/.pi/agent/skills` and `~/.agents/skills`, its [Agent Plugins](#agent-plugins), `/usr/share/skills` (for every agent, written by root), global plugins, the built-ins (`agent`, `licks`, `sprinkles`, `browser`, `skill-authoring`, …) and packages' `pi.skills`. A skill without a description is skipped; other problems are one `warn` lick each. A **prompt template** is a Markdown file in `~/.pi/agent/prompts`, typed as `/<name> [arguments]`; `/skill:<name> [request]` calls a skill. Only text typed in a composer is expanded.

### Agent Plugins

An [Agent Plugin](https://agent-plugins.org) (spec 1.0.0 or 1.1.0) is a folder of skills and MCP servers, which [upskill](https://github.com/ai-ecoverse/gh-upskill) installs to `~/.agents/plugins/<name>/` (or `/usr/share/agent-plugins` for every cone). The agent loads plugins as the spec says but never installs them or runs their hooks. **A plugin's MCP servers are off** until you turn them on in Settings › MCP servers. A problem is one `warn` lick, and only what it names is skipped.

### Pi extensions

With the worker option `piExtensions` (off by default), the worker runs pi coding-agent extensions (a package's `pi.extensions`). Nothing runs before the owner approves the package's exact code; a code change needs a new approval. `registerTool`, the `tool_call` and `tool_result` events and `pi.exec` work; other APIs load and do nothing. A package that can't load is a `warn` lick.

### Codemode

The [`codemode`](https://www.npmjs.com/package/@earendil-works/pi-codemode) tool lets the model write a short JavaScript program that calls its tools, so only its output reaches the context. Its calls pass the same gates. In a guest's run a script has no MCP tools, and `store()` and `load()` keep a store for each guest seat, apart from the owner's. `"defaultTools": ["-codemode"]` in the agent's `settings.json` turns it off.

### Workflows

A **workflow** is a Claude Code dynamic workflow script (`.workflow.js`, after [`awsl-workflow@1`](https://github.com/XhinLiang/awsl/blob/main/docs/specifications/awsl-workflow-1.md)), run as a durable task with a scoop per `agent()` step, at most 1,000 per run. `agent workflow run <file | name> [--args <json>] [--budget <tokens>] [--wait]`, `list`, `status`, `stop` and `save` manage runs; `agent workflow help` has the script API.

### MCP servers

MCP servers over Streamable HTTP become agent tools. Add one in **Settings › MCP servers**, or in `mcp.json` (`/etc/slicc/agent/` with kernel users, `/home/.pi/agent/` without), in pi's format:

```json
{
  "mcpServers": {
    "docs": {
      "url": "https://docs.example/mcp",
      "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" },
      "toolExposure": { "search": "direct", "delete_*": "hidden" }
    }
  }
}
```

- **Fields:** `url`, `type` (`http` or `streamable-http`), `headers`, `exposure`, `toolExposure`, `enabled`, `timeout`, `description` and `oauth`.
- **Refused:** stdio (bridge it with [mcpcat](https://github.com/ai-ecoverse/mcpcat)), SSE, literal secrets (write `${NAME}`, filled by the vault) and the page's own origin. A bad entry is one `warn` lick; the rest still connect.
- **Tools** are `mcp__<server>__<tool>`, reachable from codemode by default, or `direct`, `deferred` or `hidden`. Scoops inherit their cone's servers, narrowed by their `tools:`.
- A server that answers 401 offers Connect, an OAuth sign-in whose tokens go to the vault.

### Memory

Context files load on every request: `~/.pi/agent/AGENTS.md`, then an `AGENTS.md` or `CLAUDE.md` in each folder from `/` down to the working directory, inside `/home`. Each scope (global, cone, role) has a `MEMORY.md` of `## <section>` and `### <title>` entries, written with `memory_write` or the Memory panel; secrets are redacted. Before compaction, and when a cone idles, the agent extracts what's worth keeping. Settings, in the agent's `settings.json`:

| Key | Default | Does |
|---|---|---|
| `memory.extract` | `true` | `false` turns extraction off |
| `memory.idleMinutes` | `30` | idle time before extraction (`0`: never) |
| `memory.extractModel` | the cone's | a cheaper `provider/model` for extraction and titles |
| `compaction.idleMinutes` | `65` | idle time before compaction (`0`: never) |
| `dream.idleMinutes` | `480` | idle time before dreaming (`0`: never) |
| `titles` | `true` | `false` turns model-written titles off |

#### Dreams

A cone quiet for `dream.idleMinutes` dreams: a **memory dream** consolidates its `MEMORY.md`, and a **knowledge-base dream** files what the cone learned, as far as it fits the bundle's subject, into an OKF bundle (its [llm-wiki](https://github.com/ai-ecoverse/skills/tree/main/skills/llm-wiki) root, or the roots in `dream.bundles`; `[]` turns them off). An empty bundle takes everything until its `index.md` says what it is about.

- **Only with `users: 'enforce'`.** A knowledge-base dream runs bash as a kernel user of its own that may write only the bundle. Otherwise the cone gets one `warn` lick saying so; its memory dream still runs.
- **Without the network.** Where SLICC can't cut a dream's programs off from the network, the dream is skipped and the cone gets one `warn` lick. Reloading SLICC may help; some browsers can't do it. SLICC tries again when it starts and when the cone has been quiet, and the next dream files the same turns.
- **Your layout rules come first.** Write down how notes are named, filed, linked and listed in the bundle's `index.md` or in a `WIKI.md` beside it, for example that `index.md` lists no single notes. A dream is told to follow that before SLICC's own rules, for the layout only, and never to change `WIKI.md`. Without such rules, SLICC's own hold.
- **The dream works on a copy** of the bundle that only it can read. SLICC writes the changes back when the dream is done; one that fails or is stopped before that changes nothing. A folder of your computer mounted in `/mnt` counts only once you list it in `dream.bundles`. If a listed path lies in a home folder, or is a link there, the folder it leads to must belong to the user of that home; otherwise no dream runs there, and `memory dreams` says why.
- **Writing back keeps the old files.** First SLICC saves every file the dream changed or removed. `memory dreams` lists these saved folders and how to get a file back; they stay for 30 days, at most ten dreams and 100 MB for each bundle. Then each file is put in place whole, so an edited one gets a new creation date, and in a folder of your computer other accounts there can't read it any more. A file you changed meanwhile stays as you left it. If a file can't be written, for example because your computer doesn't allow its name, no file and no line of text is removed anywhere, `memory dreams` names what is missing and where the old files are, and the next dream is told so and files those turns again. At the end SLICC looks at the files the dream changed or removed once more: if one that had text is empty now, or SLICC can't look, the dream counts as failed, `memory dreams` says why and where the old files are, and the next one files those turns again. Links and hidden files are left alone.
- **A dream that doesn't finish writing** is undone: every old file goes back into the bundle, also if your computer is only linked again later or you pick the folder again. If a newer file has its name and doesn't contain the whole old text, it goes beside it as `x (before the dream).md`, and `memory dreams` names it. No dream starts there before all are back. If another folder is at that path by then, SLICC writes none of the old files into it: they wait for the right one, dreams for the new one run, and `memory dreams` says how to give the old files up.
- **How long a dream took to start** stands at the end of its row in `memory dreams`, for example `start 12.3 s: notes 8.1, modes 2.9, other 1.3 (554 notes)`: seconds for copying the notes, for the copy's owners and rights, and for everything else. A start that failed shows it too; older dreams don't.
- **A very large knowledge base** can take too long: SLICC copies it before each dream and gives up after 15 minutes. `memory dreams` then says how many files it has, unless counting them takes too long too. List a smaller folder in `dream.bundles`. SLICC tries the large one again when it has clearly fewer files, after a week, or when you run `memory dream`.
- **What it reads.** Of the cone's files, its bash (`ls`, `rg`, `find` and the rest) reaches only the bundle and the dream's sources. The `read` tool opens the others, by path, if the cone can read them and they are regular files. The `ls` and `grep` tools list and search them (plain text, up to limits they name).
- **`dream.allow`** (`{ "tools": [...], "commands": [...] }`, names to add or `-name` to remove) changes what it may run. By default: `read`, `ls`, `grep`, `write`, `edit`, `bash`, read-only commands and `wiki`. Anything else is refused. Commands you add have no network in SLICC, and none gets a secret, not even one you grant to every bash. A dream can read and search what its cone can read, so an MCP tool you list there could send that out.
- `dream.model` picks its model. A root it can't use skips the dream. The cone gets one `warn` lick for each kind of problem, and again only after a dream there has worked; `memory dreams` always shows the latest one.

#### The gelatiere

SLICC's resident advisor is a scoop with the `gelatiere` role. `gelatiere init` starts it with a nightly pass that suggests skills, tips and use cases in the suggestions sprinkle; `list`, `install <id>`, `dismiss <id>` and `status` manage them, and `~/.pi/agent/GELATIERE.md` is its editable procedure. A suggestion from a guest's run says so, and what the cone does about it is reviewed as the guest's.

### The browser

The BIOS puts [slicc-cdp](https://github.com/ai-ecoverse/slicc-cdp)'s `playwright-cli` on PATH, pointed at the [SLICC extension](https://github.com/ai-ecoverse/slicc-extension), so agents can use your browser with your logins. The built-in `browser` skill teaches them to touch only their own tabs, and which actions need your yes first. `read` of an image returns the image, and `<img:PATH>` lines in command output show inline (see [Images from command output](#bash-and-files-on-slicc-kernel)). SLICC's own pages are off limits.

### The freezer

The Freezer lists every conversation. **Delete cone** freezes a cone with its scoops; **Thaw** brings it back (a stopped scoop thaws as a new cone); **Remove** deletes it; **New conversation** (`/clear`) freezes the old chat. `freezer list`, `show <id>` and `thaw <id>` do the same from bash. A SLICC 6 profile zip imports here, all or nothing, with crons and webhooks switched off and a report in `/root/v6-import-<date>.md`.

### Panels

`panel list`, `open`, `close`, `focus` and `move` drive a tab's panels from an agent or a terminal; an agent reaches only tabs showing its own cone.

- **Sprinkles** are `.shtml` panels in a cone's `~/sprinkles`, opened with `panel open sprinkle:<name>`. They talk to their cone with `slicc.lick()` and may run their own `cgi-bin/` scripts as the owner's kernel user. A reply can embed one as a fenced `shtml` block.
- **Changes** lists unstaged git work (with `cd ~ && pnpm add -g @ai-ecoverse/wasm-git`); Accept stages, Revert discards. With kernel users, git runs as each folder's owner and starts no command from a git configuration, hooks included. A file that needs a git filter (Git LFS, for example) is listed, but only git itself can stage or restore it.
- **Monitor** shows tasks, cost and processes by agent, never arguments or credentials.

### Approvals

Approvals cover a guest's message, every tool call in a guest's run, the owner's own tool calls when the policy asks, `sudo`, media capture from a guest's run, and loading a pi extension. They show on every owner device and in [slicc-cli](https://github.com/ai-ecoverse/slicc-cli)'s `slicc approvals`. Answers are Allow once, Always, Deny, and Deny and stop for an agent's `sudo`. An item settles unanswered after 5 minutes (an extension's waits); a timed-out `sudo` can still be run with Run now.

**The automatic judge** decides by the owner's intent (`/etc/slicc/APPROVALS.md`, recent owner messages and memory), never the requester's, on `approvals.judgeModel` (`adobe/clef` by default) or the chat model. It approves only clearly routine requests. Anything unclear goes to a person, and so does a request it can't judge whole because the request or the owner's own words are too long. The chat model isn't asked while the policy looks like it holds a secret. `npm run eval:judge` measures it against [`evals/judge.json`](evals/judge.json).

**A program SLICC can't identify is untrusted.** That is one running as a cone or scoop that carries no mark of the run, person or sprinkle that started it. Its `sudo` waits for a person and is shown as such a program, without the judge, Always or Run now, and starts no sudo timestamp. It can't capture the screen, camera or microphone, and `agent`, `memory` and SLICC's other commands refuse it. A cron job from before this rule keeps sending its cron licks; its cone is told once when anything else is refused, and setting the job up again fixes that.

**A guest's programs have no `sudo`,** and can't start a dream, change the cone's model or thaw a conversation.

**Changed instructions aren't followed.** SLICC doesn't use `AGENTS.md` files, skills, role memory, watches, webhooks or a `~/.slicc/crontab` changed while a guest's program, or one it can't identify, was running. It tells you which; to use one, save it again once that program has ended (in a skill, each changed file), also if you changed it in SLICC's file view.

### Approval policy

Owner devices set it with `approvalPolicySet`: `sudo.approver` (`user`, or `agent` for the judge), `sudo.runLate.maxAgeMinutes` (1440; `0` turns Run now off), `owner.tools` (`off`, `user` or `agent`), `guests.maxSeatDays` (30), `guests.freeWork` (true; `false` forbids work without asking) and the gates guests may use.

### Remote control

`remoteControl(connection)` serves a linked [slicc-cli](https://github.com/ai-ecoverse/slicc-cli)'s `slicc prompt`, `watch`, `wait`, `abort`, `agents` and `approvals`, with tool names and short summaries, never tool output.

### Guest seats

A guest seat is a revocable seat on one cone: the guest sees that cone's conversation from the invitation on, with the output of the owner's commands, and has a composer, nothing else. The owner mints one with a label, an expiry and two gates (who approves the guest's messages, and who approves tool calls in runs they start); the guest's page calls `connectGuest(endpoint)`. If that fails with `EHOSTUNREACH`, keep the link and try again; with `EACCES`, forget it. The model reads guest messages as a guest's, not the owner's, and a guest's message always gets a run of its own.

**What came before the invitation never reaches the guest's page.** Sliccy still knows it, so a guest can ask about it. To keep it apart, start a new conversation first.

Tools in a guest's run work as a kernel user of the guest's own, in a folder that is empty at first. The user's record in the kernel says where it is, by default `/home/guest-<id>`:

- **Without asking:** you can let a guest work in that folder without a review for each step (`work: 'free'` when inviting, `guestWork(id, 'free' | 'asks')` later). Such calls are marked in the conversation. It counts only while a run has nothing but this guest's messages, and only where SLICC can limit the guest's storage and memory and keep them out of your other folders. Where their programs aren't cut off from the network, commands still need a review. If SLICC ends while one of their programs is running, or they run too many, every step needs a review again until you allow it anew.
- **Your files:** they can't be changed. You are always asked, with the path, each time the agent needs to read one for a guest. It can't read linked folders yet.
- **Copies of your folders:** you can give a guest a copy of a folder, also of a linked one. You first see how many files it has and which stay out: what git ignores, the history, installed packages, links that lead out, files over 10 MB, and files that look like secrets, which you can add one by one. No check finds every secret. You see what the guest changed, added or deleted, and take over what you want; a file you changed too stays yours. You can update a copy with your newer files, and take it back at any time; a request that is running goes on and is told. While a linked folder isn't linked, nothing is updated or taken over. If SLICC doesn't recognise it when you link it again, take the copy back and share the folder again; you can still open what the guest changed, but not take it over.
- **The guest's files:** your own runs can't open them. You compare each file with yours, and accept it into a folder you pick or discard it, which only hides it. Files that steer Sliccy, can run or can't be shown are accepted one by one, and deletions apart from everything else. An accepted file counts as yours. In a linked folder, other accounts on that computer may no longer be able to read it.
- **Programs:** SLICC counts them every 2 seconds. If more than 64 run at once, it ends all of them, and you and the running request read why.
- **Not available:** the internet (so no installs from npm or PyPI), `sudo`, the browser, memory and scoops, and programs that keep running: every program of the guest ends when their request does. MCP servers work, with your review, but not from inside a script.
- **When the seat ends** (revoked, expired or its conversations deleted for good), the guest's run and programs stop, and their copies go away. What they changed or made stays for 7 more days, for you to accept; a notice tells you a day before anything you haven't decided about is deleted. The Freezer stops them too, until thawed, and so does restarting the agent.
- **Paused:** while a folder you mounted is open to the guest, their tools don't run, and a notice to you names it.

This needs `users: 'enforce'` and a kernel and page that support it; otherwise a guest's tools are refused, and the message says to reload SLICC. Without kernel users, guests' tools work as the agent, with your review.

### Credentials

The worker never holds a secret's value. Values live in [slicc-vault](https://github.com/ai-ecoverse/slicc-vault); the agent sees placeholders (`fnox_proxy_…`) that the vault fills only on requests it allows.

- **Model and MCP keys** are entered in Settings and sealed in the vault.
- **Programs** get secrets from fnox, by the rules in `/etc/fnox/config.toml` (the owner accepts one by approving the `sudo` that writes it) and `/etc/slicc/secrets-policy.toml`. `/secrets` lists names and placeholders, never values.
- **Scrubbing.** Tool output, files read, MCP results, memory, licks and everything a device shows pass the vault's scrub first; while the vault is unreachable, that work waits.

## The kernel

`@ai-ecoverse/slicc-kernel` is a peer dependency (`>=1.172.2 <2`) and must match the kernel the page runs; slicc-bios pins the certified one. Features that need a newer kernel are skipped on older ones.

## Patched dependencies

Fixes to pi stay here and are never sent upstream. [`patches/patches.json`](patches/patches.json) lists each one (a runtime `monkeypatch`, a `patch-package` file, or an `environment` the host must provide) with its version, reason and when to remove it; `npm run lint:patches` ([`scripts/check-patches.mjs`](scripts/check-patches.mjs)) fails when one no longer matches.

## Develop

```sh
npm install
npm run build
npm test
npm run lint
```

`npm test` runs the integration tests in [`test/integration/`](test/integration) in Chromium through the [slicc-shared-web](https://github.com/ai-ecoverse/slicc-shared-web) harness, on pi's faux provider. **The integration tests are the specification:** they test behaviour through public surfaces, and every behaviour change or fix comes with one. Unit tests stay in the gitignored `test/unit/`. CI ([`ci.yml`](.github/workflows/ci.yml)) runs lint, the integration suite and AI reviews; a push to `main` publishes with semantic-release, and only `fix`, `feat` and `perf` commits release.

### Upgrading pi durable

Each pi durable upgrade that changes the session database is one-way: an older agent can't open the profile afterwards.

| slicc-agent | pi durable | `durableSchema` | Rollback |
|---|---|---|---|
| 7.x, 8.x | 1.4 – 1.6 | 2 | not past 6.19.13 |
| 9.x | 1.8 | 3 | not past 9.0 |
| 10.x | 1.9 – 1.10 | 3, `profile` 1 | bios won't start 9.x on it |

`profile` or `durableSchema` rise only in a major release whose notes say so.
