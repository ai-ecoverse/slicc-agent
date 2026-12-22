import './lazy-imports.ts';
import type { Provider } from '@earendil-works/pi-ai';
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import { ADOBE, adobeProvider } from './adobe.ts';
import { codexProvider } from './codex.ts';
import { COPILOT, copilotProvider } from './copilot.ts';
import { LOCAL, localContext, localEndpoint, localProvider } from './local.ts';
import { OPENROUTER, openrouterSignIn } from './openrouter.ts';
import { BEDROCK } from './preferred.ts';
import { CODEX, DEVICE_SIGN_INS } from './sign-ins.ts';

export interface FieldOption {
  value: string;
  label: string;
}

export interface FieldInput {
  name: string;
  label: string;
  required?: boolean;
  placeholder?: string;
  help?: string;
  customBase?: true;
  vaultSetting?: string;
  options?: readonly FieldOption[];
  value?: string;
}

export interface FieldSpec extends FieldInput {
  env(value: string): Record<string, string> | string;
}

const RESOURCE = /^[a-z0-9][a-z0-9-]{0,62}$/i;
const DEPLOYMENTS = /^[^=,\s]+\s*=\s*[^=,\s]+(\s*,\s*[^=,\s]+\s*=\s*[^=,\s]+)*$/;

export function httpsBase(value: string): URL | undefined {
  const url = URL.parse(value);
  if (url?.protocol !== 'https:' || url.username || url.password) return undefined;
  return url.port === '' || url.port === '443' ? url : undefined;
}

function azureEndpoint(value: string): Record<string, string> | string {
  if (RESOURCE.test(value)) return { AZURE_OPENAI_RESOURCE_NAME: value };
  const url = httpsBase(value);
  if (!url)
    return 'Enter your Azure resource name, or its endpoint as an https:// address without a port or a user name.';
  return { AZURE_OPENAI_BASE_URL: url.href.replace(/\/+$/, '') };
}

export const AZURE = 'azure';
export const VERTEX = 'google-vertex';

export function azureBase(env: Readonly<Record<string, string>>): string | undefined {
  if (env.AZURE_OPENAI_BASE_URL) return env.AZURE_OPENAI_BASE_URL;
  const name = env.AZURE_OPENAI_RESOURCE_NAME;
  return name ? `https://${name}.openai.azure.com/openai/v1` : undefined;
}

const REGION = /^[a-z]{2,}(-[a-z]+)+-\d{1,2}$/;
const ACCOUNT = /^[0-9a-f]{32}$/i;
const GATEWAY = /^[A-Za-z0-9_-]{1,64}$/;

const checked =
  (pattern: RegExp, env: string, problem: string) =>
  (value: string): Record<string, string> | string =>
    pattern.test(value) ? { [env]: value } : problem;

const BEDROCK_REGIONS: readonly (readonly [string, string])[] = [
  ['ap-northeast-1', 'Asia Pacific (Tokyo)'],
  ['ap-northeast-2', 'Asia Pacific (Seoul)'],
  ['ap-northeast-3', 'Asia Pacific (Osaka)'],
  ['ap-south-1', 'Asia Pacific (Mumbai)'],
  ['ap-south-2', 'Asia Pacific (Hyderabad)'],
  ['ap-southeast-1', 'Asia Pacific (Singapore)'],
  ['ap-southeast-2', 'Asia Pacific (Sydney)'],
  ['ca-central-1', 'Canada (Central)'],
  ['eu-central-1', 'Europe (Frankfurt)'],
  ['eu-central-2', 'Europe (Zurich)'],
  ['eu-north-1', 'Europe (Stockholm)'],
  ['eu-south-1', 'Europe (Milan)'],
  ['eu-south-2', 'Europe (Spain)'],
  ['eu-west-1', 'Europe (Ireland)'],
  ['eu-west-2', 'Europe (London)'],
  ['eu-west-3', 'Europe (Paris)'],
  ['sa-east-1', 'South America (São Paulo)'],
  ['us-east-1', 'US East (N. Virginia)'],
  ['us-gov-east-1', 'AWS GovCloud (US-East)'],
  ['us-gov-west-1', 'AWS GovCloud (US-West)'],
  ['us-west-2', 'US West (Oregon)'],
];

export const DEFAULT_REGION = 'us-west-2';

export const REGION_FIELD: FieldSpec = {
  name: 'region',
  label: 'Region',
  help: 'The AWS region your Bedrock models run in.',
  options: BEDROCK_REGIONS.map(([value, label]) => ({ value, label: `${label}, ${value}` })),
  value: DEFAULT_REGION,
  env: checked(REGION, 'AWS_REGION', 'Enter an AWS region such as us-west-2.'),
};

const ACCOUNT_FIELD: FieldSpec = {
  name: 'account',
  label: 'Account ID',
  required: true,
  placeholder: '0123456789abcdef0123456789abcdef',
  help: 'The 32-character ID on your Cloudflare dashboard’s account overview.',
  vaultSetting: 'CLOUDFLARE_ACCOUNT_ID',
  env: checked(
    ACCOUNT,
    'CLOUDFLARE_ACCOUNT_ID',
    'A Cloudflare account ID is 32 characters of 0–9 and a–f.'
  ),
};

const AZURE_FIELDS: readonly FieldSpec[] = [
  {
    name: 'endpoint',
    label: 'Endpoint',
    required: true,
    placeholder: 'my-resource or https://my-resource.openai.azure.com',
    help: 'Your resource’s name, or its endpoint address from Keys and Endpoint.',
    customBase: true,
    vaultSetting: 'AZURE_OPENAI_RESOURCE_NAME',
    env: azureEndpoint,
  },
  {
    name: 'deployments',
    label: 'Deployments',
    placeholder: 'gpt-5.4=my-gpt',
    help: 'Only for deployments named differently from their model, as model=deployment, separated by commas.',
    env: (value) =>
      DEPLOYMENTS.test(value)
        ? { AZURE_OPENAI_DEPLOYMENT_NAME_MAP: value }
        : 'Write each deployment as model=deployment, separated by commas.',
  },
];

const GATEWAY_FIELD: FieldSpec = {
  name: 'gateway',
  label: 'Gateway ID',
  required: true,
  placeholder: 'my-gateway',
  help: 'The name of your gateway under AI › AI Gateway.',
  vaultSetting: 'CLOUDFLARE_GATEWAY_ID',
  env: checked(
    GATEWAY,
    'CLOUDFLARE_GATEWAY_ID',
    'A gateway ID is letters, digits, - and _, up to 64 characters.'
  ),
};

const LOCAL_FIELDS: readonly FieldSpec[] = [
  {
    name: 'endpoint',
    label: 'Endpoint',
    required: true,
    placeholder: 'http://127.0.0.1:11434/v1',
    help: 'Ollama http://127.0.0.1:11434/v1, LM Studio :1234/v1, llama.cpp :8080/v1, vLLM :8000/v1, ortllama :11435/v1 or http://11435.kernel.localhost/v1. An http:// address must be on this machine, your network or your tailnet.',
    customBase: true,
    env: localEndpoint,
  },
  {
    name: 'context',
    label: 'Context window',
    placeholder: '32768',
    help: 'In tokens, for a server that doesn’t report it.',
    env: localContext,
  },
];

export type ProviderAuth = 'api-key' | 'oauth' | 'fields' | 'local';

export interface MakeOptions {
  version?: string;
}

export interface ProviderSpec {
  description?: string;
  keyUrl?: string;
  cors?: boolean;
  vaultName?: string;
  auth?: ProviderAuth;
  keyless?: true;
  fields?: readonly FieldSpec[];
}

export interface ProviderOverride extends ProviderSpec {
  make?: (upstream: Provider, options: MakeOptions) => Provider;
}

export interface ProviderAddition extends ProviderSpec {
  id: string;
  description: string;
  make: (options: MakeOptions) => Provider;
}

export const OVERRIDES: Readonly<Record<string, ProviderOverride>> = {
  [BEDROCK]: {
    description: 'Claude and other models on AWS, with a Bedrock API key.',
    keyUrl: 'https://console.aws.amazon.com/bedrock/home#/api-keys',
    cors: true,
    vaultName: 'AWS_BEARER_TOKEN_BEDROCK',
    fields: [REGION_FIELD],
  },
  'ant-ling': {
    description: 'Ling and Ring models from Ant Group.',
    keyUrl: 'https://www.ant-ling.com',
  },
  anthropic: {
    description: 'Claude models, with an API key from the Claude Console.',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    cors: true,
  },
  [AZURE]: {
    description: 'OpenAI models deployed in your own Azure OpenAI or AI Foundry resource.',
    keyUrl: 'https://portal.azure.com',
    cors: true,
    vaultName: 'AZURE_OPENAI_API_KEY',
    fields: AZURE_FIELDS,
  },
  baseten: {
    description: 'Open models hosted by Baseten.',
    keyUrl: 'https://app.baseten.co/settings/api_keys',
    cors: true,
  },
  cerebras: {
    description: 'Open models on Cerebras inference.',
    keyUrl: 'https://cloud.cerebras.ai',
  },
  'cloudflare-ai-gateway': {
    description: 'Models from many labs through your Cloudflare AI Gateway.',
    keyUrl: 'https://dash.cloudflare.com/profile/api-tokens',
    fields: [ACCOUNT_FIELD, GATEWAY_FIELD],
  },
  'cloudflare-workers-ai': {
    description: 'Open models on Cloudflare Workers AI, in your Cloudflare account.',
    keyUrl: 'https://dash.cloudflare.com/profile/api-tokens',
    fields: [ACCOUNT_FIELD],
  },
  deepseek: {
    description: 'DeepSeek’s own models.',
    keyUrl: 'https://platform.deepseek.com/api_keys',
    cors: true,
  },
  fireworks: {
    description: 'Open models hosted by Fireworks AI.',
    keyUrl: 'https://app.fireworks.ai/settings/users/api-keys',
  },
  [COPILOT]: {
    make: (upstream) => copilotProvider(upstream),
    description:
      'Claude, GPT and Gemini models on your GitHub Copilot plan, with your GitHub account.',
    vaultName: 'COPILOT_GITHUB_TOKEN',
  },
  google: {
    description: 'Gemini models, with an API key from Google AI Studio.',
    keyUrl: 'https://aistudio.google.com/apikey',
    cors: true,
    vaultName: 'GEMINI_API_KEY',
  },
  [VERTEX]: {
    description:
      'Gemini on your Google Cloud bill, with a Google Cloud API key. Google may process requests in any region.',
    keyUrl: 'https://console.cloud.google.com/agent-platform/studio/settings/api-keys',
    cors: true,
    vaultName: 'GOOGLE_CLOUD_API_KEY',
  },
  groq: {
    description: 'Open models on Groq’s fast inference.',
    keyUrl: 'https://console.groq.com/keys',
    cors: true,
  },
  huggingface: {
    description: 'Open models through Hugging Face’s inference router.',
    keyUrl: 'https://huggingface.co/settings/tokens',
    cors: true,
    vaultName: 'HF_TOKEN',
  },
  'kimi-coding': {
    description: 'Kimi models on the Kimi Code subscription.',
    keyUrl: 'https://www.kimi.com/code/console',
    vaultName: 'KIMI_API_KEY',
  },
  meta: {
    description: 'Meta’s Muse models.',
    keyUrl: 'https://developer.meta.ai',
    cors: true,
  },
  minimax: {
    description: 'MiniMax’s models.',
    keyUrl: 'https://platform.minimax.io/user-center/basic-information/interface-key',
  },
  'minimax-cn': {
    description: 'MiniMax’s models from its China platform.',
    keyUrl: 'https://platform.minimaxi.com/user-center/basic-information/interface-key',
  },
  mistral: {
    description: 'Mistral and Devstral models from La Plateforme.',
    keyUrl: 'https://console.mistral.ai/api-keys',
    cors: true,
  },
  moonshotai: {
    description: 'Kimi models from Moonshot AI.',
    keyUrl: 'https://platform.moonshot.ai/console/api-keys',
    cors: true,
  },
  'moonshotai-cn': {
    description: 'Kimi models from Moonshot AI’s China platform.',
    keyUrl: 'https://platform.moonshot.cn/console/api-keys',
    cors: true,
  },
  nvidia: {
    description: 'Open models on NVIDIA’s API catalog.',
    keyUrl: 'https://build.nvidia.com/settings/api-keys',
  },
  openai: {
    description: 'GPT models, with an API key from the OpenAI platform.',
    keyUrl: 'https://platform.openai.com/api-keys',
    cors: true,
  },
  [CODEX]: {
    make: (upstream) => codexProvider(upstream),
    description: 'GPT models on your ChatGPT Plus or Pro plan, with your ChatGPT account.',
    vaultName: 'OPENAI_CODEX_TOKEN',
  },
  opencode: {
    description:
      'Models curated for coding agents by OpenCode Zen. Needs SLICC’s vault 1.12.2 or later.',
    keyUrl: 'https://opencode.ai/auth',
  },
  'opencode-go': {
    description:
      'Open models on the OpenCode Go subscription. Needs SLICC’s vault 1.12.2 or later.',
    keyUrl: 'https://opencode.ai/auth',
  },
  [OPENROUTER]: {
    make: (upstream) => openrouterSignIn(upstream),
    description: 'Hundreds of models from many labs, with your OpenRouter account or one key.',
    keyUrl: 'https://openrouter.ai/settings/keys',
  },
  'qwen-token-plan': {
    description: 'Qwen models on an Alibaba Cloud token plan.',
    keyUrl: 'https://modelstudio.console.alibabacloud.com',
  },
  'qwen-token-plan-cn': {
    description: 'Qwen models on an Alibaba Cloud token plan in China.',
    keyUrl: 'https://bailian.console.aliyun.com',
  },
  'qwen-token-plan-individual': {
    description: 'Qwen models on an individual Alibaba Cloud token plan.',
    keyUrl: 'https://modelstudio.console.alibabacloud.com',
  },
  'qwen-token-plan-individual-cn': {
    description: 'Qwen models on an individual Alibaba Cloud token plan in China.',
    keyUrl: 'https://bailian.console.aliyun.com',
  },
  radius: {
    description: 'Models from many labs through pi’s Radius gateway.',
    keyUrl: 'https://radius.pi.dev',
    cors: true,
  },
  together: {
    description: 'Open models hosted by Together AI.',
    keyUrl: 'https://api.together.ai/settings/api-keys',
    cors: true,
  },
  typesafe: {
    description: 'TypeSafe’s Jev decision models, to judge approvals.',
  },
  'vercel-ai-gateway': {
    description: 'Models from many labs through Vercel’s AI Gateway.',
    keyUrl: 'https://vercel.com/docs/ai-gateway/authentication',
    vaultName: 'AI_GATEWAY_API_KEY',
  },
  xai: {
    description: 'Grok models from xAI.',
    keyUrl: 'https://console.x.ai',
    cors: true,
  },
  xiaomi: {
    description: 'Xiaomi’s MiMo models.',
    keyUrl: 'https://platform.xiaomimimo.com/#/console/api-keys',
    cors: true,
  },
  'xiaomi-token-plan-ams': {
    description: 'MiMo models on a Xiaomi token plan, served from Amsterdam.',
    keyUrl: 'https://platform.xiaomimimo.com/#/console/api-keys',
    cors: true,
  },
  'xiaomi-token-plan-cn': {
    description: 'MiMo models on a Xiaomi token plan, served from China.',
    keyUrl: 'https://platform.xiaomimimo.com/#/console/api-keys',
    cors: true,
  },
  'xiaomi-token-plan-sgp': {
    description: 'MiMo models on a Xiaomi token plan, served from Singapore.',
    keyUrl: 'https://platform.xiaomimimo.com/#/console/api-keys',
    cors: true,
  },
  zai: {
    description: 'GLM models on Z.AI’s coding plan.',
    keyUrl: 'https://z.ai/manage-apikey/apikey-list',
  },
  'zai-coding-cn': {
    description: 'GLM models on Zhipu’s coding plan in China.',
    keyUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
  },
};

export const ADDITIONS: readonly ProviderAddition[] = [
  {
    id: ADOBE,
    make: ({ version }) => adobeProvider({ version }),
    description: 'Models through Adobe’s LLM proxy, with your Adobe ID.',
    auth: 'oauth',
    cors: true,
    vaultName: 'ADOBE_IMS_TOKEN',
  },
  {
    id: LOCAL,
    make: () => localProvider(),
    description:
      'Any OpenAI-compatible server, such as Ollama, LM Studio, llama.cpp, vLLM, SGLang or slicc-ortllama, on this machine, your network or https://. A key is optional.',
    cors: true,
    keyless: true,
    fields: LOCAL_FIELDS,
  },
];

export const ADDED_FIRST: readonly string[] = [BEDROCK, ADOBE];
const LISTED_LAST: readonly string[] = [LOCAL, CODEX, COPILOT];

export interface Listing {
  description: string;
  keyUrl?: string;
  auth: ProviderAuth;
  corsFree: boolean;
  vaultName: string;
  keyless?: true;
  fields?: readonly FieldSpec[];
}

export interface ProviderEntry {
  id: string;
  listing: Listing;
  make(options: MakeOptions): Provider;
}

const upper = (text: string) => text.toUpperCase().replace(/[^A-Z0-9]/g, '_');

export function listingOf(id: string, name: string, spec: ProviderSpec): Listing {
  return {
    description: spec.description ?? `${name} models.`,
    ...(spec.keyUrl ? { keyUrl: spec.keyUrl } : {}),
    auth: spec.auth ?? (DEVICE_SIGN_INS.has(id) ? 'oauth' : spec.fields ? 'fields' : 'api-key'),
    corsFree: !spec.cors,
    vaultName: spec.vaultName ?? `${upper(id)}_API_KEY`,
    ...(spec.keyless ? { keyless: spec.keyless } : {}),
    ...(spec.fields ? { fields: spec.fields } : {}),
  };
}

const rank = (id: string) =>
  ADDED_FIRST.includes(id)
    ? ADDED_FIRST.indexOf(id) - ADDED_FIRST.length
    : LISTED_LAST.indexOf(id) + 1;

export function providerEntries(
  upstream: readonly Provider[] = builtinProviders() as Provider[],
  overrides: Readonly<Record<string, ProviderOverride>> = OVERRIDES,
  additions: readonly ProviderAddition[] = ADDITIONS
): ProviderEntry[] {
  const added = new Set(additions.map((addition) => addition.id));
  const builtin = upstream.flatMap((provider): ProviderEntry[] => {
    const override = Object.hasOwn(overrides, provider.id) ? overrides[provider.id] : {};
    if (added.has(provider.id)) return [];
    return [
      {
        id: provider.id,
        listing: listingOf(provider.id, provider.name ?? provider.id, override),
        make: (options) => override.make?.(provider, options) ?? provider,
      },
    ];
  });
  const extra = additions.map(
    (addition): ProviderEntry => ({
      id: addition.id,
      listing: listingOf(addition.id, addition.id, addition),
      make: addition.make,
    })
  );
  return [...builtin, ...extra].sort((a, b) => rank(a.id) - rank(b.id));
}

export const LISTINGS: ReadonlyMap<string, Listing> = new Map(
  providerEntries().map((entry) => [entry.id, entry.listing])
);

export function sliccProviders(version?: string): Provider[] {
  return providerEntries().map((entry) => entry.make({ version }));
}
