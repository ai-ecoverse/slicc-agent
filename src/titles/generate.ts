import type { Context } from '@earendil-works/chord/context';
import type { Api, AssistantMessage, Message, Model } from '@earendil-works/pi-ai';
import type { Models } from '@earendil-works/pi-ai/models';
import type { EntryRecord } from '@earendil-works/pi-durable';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { answerText } from '../agent.ts';
import { extractSettings } from '../memory/extract.ts';
import { redactSecrets } from '../memory/format.ts';
import { scrubText } from '../secrets/scrub.ts';

export const TITLE_PROMPT =
  'Give this chat a title of three to six words that says what it is about, in the language the user writes in. Answer with the title only, without quotes.';

export const LABEL_PROMPT =
  'Label this group of tool runs in three to eight words, starting with a present participle that says what they do, such as "Checking the failing build logs". Answer with the label only, without quotes.';

export const STEP_PROMPT =
  'Label this tool run in three to eight words, starting with a present participle that says what it does, such as "Installing the skill into a staging folder". Answer with the label only, without quotes.';

export const TRANSCRIPT_LENGTH = 4000;

type Switch = 'titles' | 'toolLabels' | 'toolIntents';

function settingOn(text: string | undefined, key: Switch): boolean {
  try {
    return (JSON.parse(text ?? '{}') as Record<string, unknown>)[key] !== false;
  } catch {
    return true;
  }
}

export function titlesOn(text: string | undefined): boolean {
  return settingOn(text, 'titles');
}

export function labelsOn(text: string | undefined): boolean {
  return settingOn(text, 'toolLabels');
}

export function intentsOn(text: string | undefined): boolean {
  return settingOn(text, 'toolIntents');
}

export function settingsText(
  env: Pick<ExecutionEnv, 'readTextFile'>,
  home: string,
  dir = `${home}/.pi/agent`
): (context: Context) => Promise<string | undefined> {
  return async (context) => {
    const read = await env.readTextFile(`${dir}/settings.json`, context);
    return read.ok ? read.value : undefined;
  };
}

function textOf(entry: EntryRecord): string {
  return answerText(entry.model?.[0]?.content).trim();
}

export function transcriptOf(entries: readonly EntryRecord[]): string {
  return entries
    .filter((entry) => entry.kind === 'pi.user' || entry.kind === 'pi.assistant')
    .map((entry) => `${entry.kind === 'pi.user' ? 'User' : 'Agent'}: ${textOf(entry)}`)
    .join('\n');
}

export async function scrubbed(raw: string, limit = TRANSCRIPT_LENGTH): Promise<string> {
  const redacted = redactSecrets(raw).text;
  return (await scrubText(redacted)).slice(0, limit);
}

export function scrubTranscript(entries: readonly EntryRecord[]): Promise<string> {
  return scrubbed(transcriptOf(entries));
}

type Settings = (context: Context) => Promise<string | undefined>;

export type Asked = { text: string; answer: AssistantMessage };

export async function completeText(
  models: Pick<Models, 'completeSimple'>,
  found: Model<Api>,
  text: string,
  max: number,
  options: {
    signal?: AbortSignal;
    headers?: Record<string, string>;
    onResponse?: (response: { status: number; headers: Record<string, string> }) => void;
  } = {}
): Promise<Asked | undefined> {
  const message = await models.completeSimple(
    found,
    {
      messages: [
        { role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() } as Message,
      ],
    },
    { maxTokens: max, ...options }
  );
  if (message.stopReason === 'error') return undefined;
  const said = message.content
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('')
    .trim();
  return { text: said, answer: message };
}

function smallModel(models: Models, settings: Settings, key: Switch, prompt: string, max: number) {
  return async (
    transcript: string,
    model: string,
    context: Context,
    admit: () => boolean = () => true,
    asked = prompt
  ): Promise<Asked | undefined> => {
    const text = await settings(context);
    if (!settingOn(text, key)) return undefined;
    const chosen = extractSettings(text).model;
    const [provider, ...rest] = model.split('/');
    const ref = chosen ?? (provider && rest.length ? { provider, modelId: rest.join('/') } : null);
    const found = ref ? models.getModel(ref.provider, ref.modelId) : undefined;
    if (!found || !transcript || !admit()) return undefined;
    const signal = context.abortSignal;
    return completeText(models, found, `${asked}\n\n${transcript}`, max, signal ? { signal } : {});
  };
}

export function titler(models: Models, settings: Settings) {
  const ask = smallModel(models, settings, 'titles', TITLE_PROMPT, 40);
  return async (transcript: string, model: string, context: Context) =>
    (await ask(transcript, model, context))?.text;
}

export function labeler(models: Models, settings: Settings) {
  return smallModel(models, settings, 'toolLabels', LABEL_PROMPT, 40);
}

export type Labeler = ReturnType<typeof labeler>;
