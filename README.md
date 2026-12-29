# slicc-agent

![Sliccy, a felt ice-cream cone, as a secret agent in hat and trench coat, holding a sealed letter](https://raw.githubusercontent.com/ai-ecoverse/slicc-agent/main/docs/hero.webp)

SLICC's agent core: the part of [SLICC](https://www.sliccy.ai) that talks to models, runs tools and remembers every conversation. It runs in a web worker on pi's [durable](https://github.com/earendil-works/pi/tree/main/packages/durable) harness, next to [slicc-kernel](https://github.com/ai-ecoverse/slicc-kernel) (bash and files) and [slicc-spectrum](https://github.com/ai-ecoverse/slicc-spectrum) (chat, settings and panels). [slicc-bios](https://github.com/ai-ecoverse/slicc-bios) installs and starts it.

## Why it exists

SLICC runs a whole agent in a browser tab, so the agent has to survive reloads, crashes and upgrades, be shared safely with other devices and guests, and never see the secrets it uses. pi supplies the harness; this package adds helper agents, events, memory, sharing and approvals.

## Install

```sh
npm install @ai-ecoverse/slicc-agent
```

The package is ESM with its npm dependencies built in (licenses: `dist/THIRD-PARTY-NOTICES.txt`). It needs a browser with dedicated workers, OPFS and Web Locks. Its peer dependencies are [`@ai-ecoverse/slicc-kernel`](#the-kernel) and, for types only, `@ai-ecoverse/slicc-spectrum` (`^2.29.0`).

| Entry point | What it is |
|---|---|
| `@ai-ecoverse/slicc-agent` | the worker side: `openAgent`, storage, `hostAgent`, `serveConnections` |
| `@ai-ecoverse/slicc-agent/page` | the page side: `startAgent`, `connectAgent`, `connectGuest`, `remoteControl` |
| `@ai-ecoverse/slicc-agent/spectrum` | `createAgentModel`, which turns a connection into slicc-spectrum's ports |
| `@ai-ecoverse/slicc-agent/agent-worker` | the complete worker SLICC starts |
| `@ai-ecoverse/slicc-agent/testing` | a raw link client for refusal tests |

Within a major version, these entries only gain things.

## Quick start

Start the worker from the page, attach it to the page's kernel, and show it in `<slicc-app>`:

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

One tab at a time owns the worker; other tabs and devices [connect to it](#use).

## What you can rely on

- **Secrets never reach the worker or a model.** The agent sees placeholders. See [Credentials](#credentials).
- **You decide who may do what.** A link's powers come from the page that opened it, never from the client. See [Guest seats](#guest-seats).
- **The first decision on an approval wins,** and `sudo` goes to a person by default. See [Approvals](#approvals).
- **Scoops are confined by the kernel** only when kernel users are `enforce`, and are told so otherwise.
- **Nothing third-party starts on its own:** not a plugin's MCP servers, not a pi extension.
- **The network is fenced.** Cookies travel only on requests that ask for them, and MCP and the browser tools can't reach SLICC's own pages.
- **Some upgrades can't be rolled back.** See [Upgrading pi durable](#upgrading-pi-durable). If you copy a session pool, copy the `<directory>-profile.json` beside it too.

## Where to go next

| You want to | Go to |
|---|---|
| boot SLICC, install packages | [slicc-bios](https://github.com/ai-ecoverse/slicc-bios) |
| understand processes, users and sudo | [slicc-kernel](https://github.com/ai-ecoverse/slicc-kernel) |
| change the chat, settings or panels | [slicc-spectrum](https://github.com/ai-ecoverse/slicc-spectrum) |
| know how secrets are sealed and filled | [slicc-vault](https://github.com/ai-ecoverse/slicc-vault) |
| drive SLICC from a terminal | [slicc-cli](https://github.com/ai-ecoverse/slicc-cli) |

## Use

To build your own worker, open the agent there and serve it to the page:

```js
import { hostAgent, openAgent, openOpfsSqliteStorage, serveConnections } from '@ai-ecoverse/slicc-agent';

const storage = await openOpfsSqliteStorage();
serveConnections(self, openAgent({ models, model, storage }).then((agent) => hostAgent(agent)));
```

`openAgent` resumes what a previous worker left unfinished; the session stays in the browser's storage. On the page, `restart()` replaces the worker and `release()` stops it. If the worker ends on its own, the chat asks to reload the page. If the agent can't start, `connect()` fails with an error (`code: 'ESTART'`) that says why and what to do.

`owner.port()` hands out a link for another tab or device, opened there with `connectAgent(port)`:

- `port({ readOnly: true })`: a view-only follower
- `port({ guest })`: a [guest seat](#guest-seats)
- `port({ pages: false, guestFiles: true })`: another browser of the owner's that may accept a guest's files

### Bash and files on slicc-kernel

**Kernel users.** Give `startAgent`'s `kernel` also `users`, `groups` and `supports`, and each cone (`cone`, `cone-2`, …) and scoop (`scoop-<handle>`) works as its own user. A cone reads its scoops' work; a scoop reads only what its cone shares (`chmod g+r`). Shared settings, `mcp.json`, `AGENTS.md`, prompts and roles are then in `/etc/slicc/agent/`, which only root writes.

**Images from command output.** A line that is exactly `<img:/absolute/path>` makes `bash` attach that PNG, JPEG, GIF or WebP to its result, at most 4 per command. [slicc-capture](https://github.com/ai-ecoverse/slicc-capture) prints such lines.

### The worker SLICC starts

`runAgentWorker(self, options)` starts it with parts of your own.

**Providers** are set up in Settings › Accounts:

- with a key or account: AWS Bedrock (the default), Adobe, Azure, Anthropic, OpenAI, Gemini, Google Vertex AI, Mistral, OpenRouter and more
- sign-ins: xAI, Kimi For Coding, ChatGPT, GitHub Copilot and OpenRouter
- `local`: any OpenAI-compatible server (Ollama, LM Studio, [slicc-ortllama](https://github.com/ai-ecoverse/slicc-ortllama)), on plain `http:` only on loopback, private networks and the tailnet

Some need a linked `slicc` or the extension; Settings says so.

### In slicc-spectrum

`createAgentModel(connection, { storage })` gives slicc-spectrum what its chat, settings and panels show. Attachments that aren't images or text are saved in `uploads/`.

### Cones and scoops

A **cone** is a top-level agent you talk to; a **scoop** is a helper with its own conversation and folder. Stopping a cone doesn't stop its scoops; `agent stop` or Drop does. Each command has `--help`:

| Command | Does |
|---|---|
| `agent --prompt "<task>"` | runs a scoop and prints its answer |
| `agent --async --prompt "<task>"` | starts a persistent scoop (cones only); `list`, `status`, `wait`, `send`, `stop` manage it |
| `agent send <cone> "<message>"` | messages another cone that shares a group with yours |
| `models`, `models use <provider/model>` | lists models, switches the caller's model |

**Roles** (`--agent <role>`) are pi agent files, in Markdown. `agent list --agents` shows them, built-ins included.

### Licks

A lick is an event from outside the conversation that reaches a cone: a file change, a schedule, a webhook, a reload or an upgrade.

Watches and webhooks are files in each cone's `~/.slicc`, picked up on save. Names are 1–64 of `a-z 0-9 . _ -`; a target is `cone` or `scoop:<handle>`. A malformed file is ignored, with a warning, until fixed.

| File | Holds |
|---|---|
| `~/.slicc/watches/<name>.json` | `{ "path": "~/notes", "glob": "**/*.md", "target": "cone", "message": "…", "debounce": 500 }` |
| `~/.slicc/webhooks/<name>.json` | `{ "target": "cone", "message": "…" }`; a process delivers with `agent send cone --lick=webhook --source <name> (<message> \| --file <path> \| -)` |

Either may add `"triage": "<which events the agent should see>"`; other events are then dropped. **Schedules** are the kernel's crontab (`crontab -`), with jobs that run `agent send … --lick=cron`:

```
# name: standup
*/15 9-17 * * mon-fri  agent send cone --lick=cron "Summarize what changed in ~/notes"
```

An older `~/.slicc/crontab` (`<schedule> <name> [<target>] [<message>]` per line) is moved there at start.

### Skills and prompt templates

A **skill** is a folder with a `SKILL.md` whose frontmatter has a `name` (at most 64 lowercase letters, digits and single hyphens; the folder name if missing) and a required `description` (at most 1,024 characters). A skill without a description is skipped.

Put skills in `~/.pi/agent/skills` or `~/.agents/skills`, or in `/usr/share/skills` for every agent. An agent's own skill wins over a shared or built-in one of the same name.

A **prompt template** is a Markdown file in `~/.pi/agent/prompts`, typed as `/<name> [arguments]`; `/skill:<name> [request]` calls a skill.

### Agent Plugins

An [Agent Plugin](https://agent-plugins.org) (spec 1.0.0 or 1.1.0) is a folder of skills and MCP servers, which [upskill](https://github.com/ai-ecoverse/gh-upskill) installs to `~/.agents/plugins/<name>/` (or `/usr/share/agent-plugins` for every cone). Hooks don't run. **A plugin's MCP servers are off** until you turn them on in Settings › MCP servers. A broken part is skipped with a warning.

### Pi extensions

The worker option `piExtensions` (off by default) runs pi coding-agent extensions (a package's `pi.extensions`), once the owner has approved the package's exact code, and again when it changes. `registerTool`, the `tool_call` and `tool_result` events and `pi.exec` work; other APIs load and do nothing.

### Codemode

The [`codemode`](https://www.npmjs.com/package/@earendil-works/pi-codemode) tool lets the model call its tools from a short JavaScript program. `"defaultTools": ["-codemode"]` in the agent's `settings.json` turns it off.

### Workflows

A **workflow** is a Claude Code workflow script (`.workflow.js`, after [`awsl-workflow@1`](https://github.com/XhinLiang/awsl/blob/main/docs/specifications/awsl-workflow-1.md)) that runs a scoop per `agent()` step. `agent workflow run <file | name> [--args <json>] [--budget <tokens>] [--wait]`, `list`, `status`, `stop` and `save` manage runs; `agent workflow help` explains scripts.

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

- **Other fields:** `type`, `exposure`, `enabled`, `timeout`, `description` and `oauth`.
- **Refused:** stdio (bridge it with [mcpcat](https://github.com/ai-ecoverse/mcpcat)), SSE, literal secrets (write `${NAME}`, filled by the vault) and the page's own origin. A bad entry is skipped with a warning.
- **Tools** are `mcp__<server>__<tool>`, reachable from codemode by default, or `direct`, `deferred` or `hidden`.
- A server that needs a sign-in (OAuth) offers Connect.

### Memory

Context files load on every request: `~/.pi/agent/AGENTS.md`, then an `AGENTS.md` or `CLAUDE.md` in each folder from `/` down to the working directory, inside `/home`. SLICC also keeps a `MEMORY.md` for everyone, for each cone and for each role. The agent adds what's worth keeping on its own, before compaction and when a cone idles; you edit it in the Memory panel. Settings, in the agent's `settings.json`:

| Key | Default | Does |
|---|---|---|
| `memory.extract` | `true` | `false` turns extraction off |
| `memory.idleMinutes` | `30` | idle time before extraction (`0`: never) |
| `memory.extractModel` | the cone's | a cheaper `provider/model` for extraction and titles |
| `compaction.idleMinutes` | `65` | idle time before compaction (`0`: never) |
| `dream.idleMinutes` | `480` | idle time before dreaming (`0`: never) |
| `titles` | `true` | `false` turns model-written titles off |

#### Dreams

When a cone has been quiet for `dream.idleMinutes`, it dreams. A **memory dream** tidies its `MEMORY.md`. A **knowledge-base dream** files what the cone learned into your notes: its [llm-wiki](https://github.com/ai-ecoverse/skills/tree/main/skills/llm-wiki) folder, or the folders you list in `dream.bundles`. A folder of your computer counts only once you list it there. A listed folder in a home must belong to that home's user.

- **Turn it off** in `settings.json`: `"dream": { "bundles": [] }` stops the filing, `"memory": false` there the tidying, and `"idleMinutes": 0` both. `memory dream` starts one now.
- **Your rules come first.** Say in the folder's `index.md` what it is about, and there or in a `WIKI.md` how to name, file and link notes.
- **Old versions are kept.** What a dream changed or removed stays saved for 30 days, at most ten dreams and 100 MB per folder. A file you changed meanwhile stays.
- **When something fails,** run `memory dreams`: it says what happened and how to restore old files. The next dream tries again. If copying a folder takes over 15 minutes, list a smaller one.
- **What it needs:** kernel users set to `enforce`, and a browser where SLICC can cut its programs off from the network. Otherwise your notes aren't touched, and the cone gets a warning.
- **What it may do:** read what its cone can read, write only to that folder, and use simple file commands and `wiki`, without secrets. `dream.allow` (`{ "tools": [...], "commands": [...] }`, names to add or `-name` to remove) changes that. An MCP tool you add could send out what it reads. `dream.model` picks its model.

#### The gelatiere

SLICC's advisor suggests skills and tips every night. `gelatiere init` starts it; `list`, `install <id>` and `dismiss <id>` manage what it suggests.

### The browser

With the [SLICC extension](https://github.com/ai-ecoverse/slicc-extension), agents can use your browser with your logins, through [slicc-cdp](https://github.com/ai-ecoverse/slicc-cdp)'s `playwright-cli`. They are told to touch only their own tabs and to ask before some actions.

### The freezer

The Freezer lists every conversation. **Delete cone** freezes a cone with its scoops; **Thaw** brings it back (a stopped scoop thaws as a new cone); **Remove** deletes it for good; **New conversation** (`/clear`) freezes the old chat. `freezer list`, `show <id>` and `thaw <id>` do the same from bash. A SLICC 6 profile zip imports here, with crons and webhooks switched off and a report in `/root/v6-import-<date>.md`.

### Panels

`panel list`, `open`, `close`, `focus` and `move` drive a tab's panels from an agent or a terminal.

- **Sprinkles** are `.shtml` panels in a cone's `~/sprinkles`, opened with `panel open sprinkle:<name>`. They talk to their cone with `slicc.lick()` and may run their own `cgi-bin/` scripts.
- **Changes** lists unstaged git work (with `cd ~ && pnpm add -g @ai-ecoverse/wasm-git`); Accept stages, Revert discards.
- **Monitor** shows tasks, cost and processes by agent.

### Approvals

SLICC asks before `sudo`, before loading a pi extension, and before a guest's messages, tool calls and screen or camera captures. Your own tool calls ask only if the policy says so. Requests show on every owner device and in `slicc approvals`. Most lapse after 5 minutes; a `sudo` that did can still be run with Run now.

**The automatic judge** answers where you choose it. It goes by your rules in `/etc/slicc/APPROVALS.md`, your recent messages and memory. It approves only clearly routine requests; the rest go to a person. It uses `approvals.judgeModel` (`adobe/clef` by default) or the chat model.

**A program SLICC can't identify is untrusted.** Only a person can approve its `sudo`, it can't capture the screen, camera or microphone, and SLICC's own commands refuse it. If this stops an old cron job, set it up again.

**Changed instructions aren't followed.** SLICC ignores `AGENTS.md` files, skills, role memory, watches and webhooks that changed while a guest's program, or one it can't identify, was running. It tells you which. To use one, check it and save it again (in a skill, each changed file) once that program has ended.

### Approval policy

Owner devices set it with `approvalPolicySet`:

| Setting | Default | Does |
|---|---|---|
| `sudo.approver` | `user` | who approves `sudo`; `agent` is the judge |
| `sudo.runLate.maxAgeMinutes` | `1440` | how long Run now works (`0`: off) |
| `owner.tools` | `off` | who reviews your own tool calls: `off`, `user` or `agent` |
| `guests.maxSeatDays` | `30` | the longest a guest seat can last |
| `guests.freeWork` | `true` | `false` forbids guests to work without asking |

### Remote control

`remoteControl(connection)` serves a linked [slicc-cli](https://github.com/ai-ecoverse/slicc-cli)'s `slicc prompt`, `watch`, `wait`, `abort`, `agents` and `approvals`. It never sends tool output.

### Guest seats

A guest seat lets someone else into one cone, until it expires or you revoke it. You pick who approves the guest's messages and tool calls. Their page calls `connectGuest(endpoint)`; if that fails with `EHOSTUNREACH`, keep the link and try again; with `EACCES`, forget it.

- **What they see:** the cone's conversation from the invitation on, with the output of your commands. Sliccy knows what came before, so a guest can ask about it; to prevent that, start a new conversation first.
- **What they can do:** write messages. Their runs work in a folder of their own, and each step waits for a review. You can allow work there without asking (`work: 'free'` when inviting, `guestWork(id, 'free' | 'asks')` later). Where SLICC can't cut their programs off from the network, commands still ask.
- **What they can't use:** the internet, `sudo`, the browser, memory, scoops, and programs that keep running. MCP servers work, with your review.
- **Your files** can't be changed, and you are asked each time a guest's run needs to read one.
- **Copies:** you can give a guest a copy of a folder and take over the changes you want. Files that look like secrets stay out unless you add them, but the check can miss some.
- **Their files:** you compare each with yours, then accept or discard it. An accepted file counts as yours.
- **When the seat ends,** their run stops and their copies go away. What they made or changed stays for 7 more days, for you to accept; a notice warns you a day before it is deleted.

This needs `users: 'enforce'` and a kernel and page that support it; otherwise their tools are refused, and the message says to reload SLICC. Without any kernel users, their tools work as the agent, with your review.

### Credentials

Secrets live in [slicc-vault](https://github.com/ai-ecoverse/slicc-vault), which fills the agent's placeholders (`fnox_proxy_…`) only on requests it allows.

- **Programs** get secrets from fnox, by the rules in `/etc/fnox/config.toml` and `/etc/slicc/secrets-policy.toml`. `/secrets` lists names and placeholders, never values.
- **Scrubbing.** The vault scrubs what a model or a device gets; while it is unreachable, that work waits.

## The kernel

`@ai-ecoverse/slicc-kernel` is a peer dependency (`>=1.172.2 <2`) and must match the kernel the page runs.

## Patched dependencies

Fixes to pi stay here and are never sent upstream. [`patches/patches.json`](patches/patches.json) lists each one, why it is there and when to remove it.

## Develop

```sh
npm install
npm run build
npm test
npm run lint
```

You need Node 24 or later. `npm test` runs the integration tests in [`test/integration/`](test/integration) in Chromium, on pi's faux provider. They are the specification: every behaviour change or fix comes with one. A push to `main` publishes with semantic-release, for `fix`, `feat` and `perf` commits.

### Upgrading pi durable

Each pi durable upgrade that changes the session database is one-way: an older agent can't open the profile afterwards.

| slicc-agent | pi durable | `durableSchema` | Rollback |
|---|---|---|---|
| 7.x, 8.x | 1.4 – 1.6 | 2 | not past 6.19.13 |
| 9.x | 1.8 | 3 | not past 9.0 |
| 10.x | 1.9 – 1.12 | 3, `profile` 1 | bios won't start 9.x on it |

`profile` or `durableSchema` rise only in a major release whose notes say so.
