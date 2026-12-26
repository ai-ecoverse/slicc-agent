import { dreamPrompt, okfDreamPrompt } from '@ai-ecoverse/pi-durable-extras/dream';
import type { ModelRef } from '@earendil-works/pi-durable';
import { plain } from '../files/tell.ts';
import type { InheritedTaint } from '../guests/guard.ts';
import { listed } from '../ran/shown.ts';
import { type Allow, allowedText, allowOf, extraText, toolAllowed } from './allow.ts';
import type { Copy } from './copy.ts';
import type { Bundle } from './kernel.ts';
import { SOURCES } from './kernel.ts';
import type { Why } from './plan.ts';
import type { Kept } from './write.ts';

export type DreamKind = 'memory' | 'kb';

export type Job = {
  id: string;
  cone: string;
  name: string;
  kind: DreamKind;
  by: 'idle' | 'hand';
  at: number;
  conversation: number;
  tail: number;
  idleMinutes: number;
  root?: string;
  chosen?: 'owner' | 'cone';
  marks?: InheritedTaint[];
  allow?: Allow;
  model?: ModelRef;
  thinkingLevel?: string;
};

export type DreamInput = Job & {
  from?: number;
  bundle?: Bundle;
  real?: string;
  copy?: Copy;
  left?: Kept[];
};

export function quiet(minutes: number): string {
  const hours = minutes / 60;
  if (Number.isInteger(hours)) return `${hours} hour${hours === 1 ? '' : 's'}`;
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

export function dayOf(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

export function opening(input: DreamInput): string {
  const day = dayOf(input.at);
  return input.by === 'idle'
    ? `It is ${day}, and cone ${input.name} has been quiet for ${quiet(input.idleMinutes)}: time to dream.`
    : `It is ${day}, and you were asked to dream over cone ${input.name}.`;
}

export function memoryPrompt(input: DreamInput): string {
  return dreamPrompt({
    opening: opening(input),
    target: `the memory file of cone ${input.name}`,
    about: 'its long-term memory, shown whole and as it is now in the memory section',
    only: 'You change it only with memory_write; nobody waits for an answer.',
    orient: 'read the memory file in the memory section whole.',
    rules:
      'Do not add anything the memory file does not already say, and look nothing up elsewhere. Make each change with memory_write: the same section and title replaces an entry, and remove: true removes one; write the merged entry first, then remove the ones it replaces. Never write a secret. If the memory file is concise already, change nothing.',
  });
}

export function actorOf(input: Pick<DreamInput, 'cone' | 'model'>): string {
  return input.model
    ? `slicc/${input.cone}/${input.model.provider}/${input.model.modelId}`
    : `slicc/${input.cone}`;
}

const LOOKS = {
  ls: 'list a folder with the ls tool',
  grep: 'search files for a plain text with the grep tool',
  read: 'read a file with the read tool, by its path',
};

function lookText(input: DreamInput, root: string): string {
  const allow = input.allow ?? allowOf(undefined);
  const ways = Object.entries(LOOKS)
    .filter(([name]) => toolAllowed(allow, name))
    .map(([, text]) => text);
  const own = `Bash runs as this dream's own user, so ls, rg, find and the like in bash reach only ${root} and the source files.`;
  if (!ways.length) return own;
  return `${own} Elsewhere, as far as cone ${input.name} can read, you can ${listed(ways)}.`;
}

const LEFT: Partial<Record<Why, string>> = {
  name: "the folder can't hold a file of that name, or not beside one with almost the same name: use another name",
  unseen: 'links and hidden files are never written: use a file whose name has no dot in front',
  way: 'something else is in the way: use another name',
  changed: 'somebody else changed it meanwhile: read it again first',
};

function leftText(left: readonly Kept[] = []): string {
  const told = Object.entries(LEFT).flatMap(([why, text]) => {
    const paths = left.filter((one) => one.why === why).map(({ path }) => plain(path));
    return paths.length ? [`${paths.join(', ')} (${text})`] : [];
  });
  return told.length
    ? ` The last dream couldn't write everything back, and nothing old was removed therefore: ${told.join('; ')}.`
    : '';
}

const OWN =
  "File only what belongs to what this knowledge base is about, judged from its index.md and its concepts, and leave out the rest of what the source files say, even if nothing is filed then. If it has no concepts yet and its index.md doesn't say, everything belongs. ";

export function kbPrompt(input: DreamInput): string {
  const root = input.real ?? input.root ?? '';
  const sources = `${input.bundle?.home}/${SOURCES}`;
  const day = dayOf(input.at);
  const from = input.from ?? 0;
  const turns = from ? 'since its last dream' : 'so far';
  const extra = extraText(input.allow ?? allowOf(undefined));
  return okfDreamPrompt({
    mode: 'file',
    opening: opening(input),
    target: 'the knowledge base',
    about: `an OKF bundle that cone ${input.name} files what it learns into`,
    root,
    sources: 'the two source files',
    detail: `${OWN}${input.copy ? `${root} is a copy of ${input.copy.live}, and what you change in it is written back there when you are done. ` : ''}${sources}/MEMORY.md is cone ${input.name}'s memory, each entry with an origin line (owner, agent, guest, mixed or unknown), and ${sources}/transcript.md is its turns ${turns}, redacted, each line starting with User:, Agent:, Guest: or Event:. Both are read-only, and both are deleted after this dream.${leftText(input.left)}`,
    cite: `an entry in \`sources\` with \`id\`, \`resource\` and \`title\`: \`{ id: memory-${day}, resource: slicc:cone/${input.cone}/memory, title: "Memory of cone ${input.name}, ${day}" }\` for the memory, and \`{ id: turns-${day}, resource: slicc:cone/${input.cone}/turns/${from + 1}-${input.tail}, title: "Turns of cone ${input.name}, ${day}" }\` for the turns`,
    untrusted:
      'transcript lines labelled Guest or Event and memory entries whose origin is guest or mixed',
    trusted: 'transcript lines labelled User and memory entries whose origin is owner',
    actor: actorOf(input),
    only: 'It is the only place you can write here; the source files are read-only, and nobody waits for an answer.',
    tools: {
      list: '`wiki okf list`',
      read: '`wiki okf show <id>`',
      search: '`wiki okf search --text <words>`',
      backlinks: '`wiki okf backlinks <id>`',
      orphans: '`wiki okf graph`',
      write: `${lookText(input, root)} Write concepts with the write and edit tools, only under ${root}. In bash you may run only ${allowedText(input.allow ?? allowOf(undefined))}, as simple commands joined by ;, &&, || or |, with no variables, command substitution or background jobs, and redirects only into ${root} or /dev/null; anything else is refused before it runs.${extra ? ` ${extra}` : ''}`,
      log: 'Log each change with `wiki log <Creation|Update|Deprecation> "<what changed, with links>"`.',
      index:
        'Never run `okf index` or `wiki okf index`: its index.md files may be written by hand.',
      validate: 'Run `wiki okf validate`, and fix every ERROR it reports.',
    },
  });
}

export function promptOf(input: DreamInput): string {
  return input.kind === 'memory' ? memoryPrompt(input) : kbPrompt(input);
}
