import { createModels } from '@earendil-works/pi-ai/models';
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, defineTool } from '@earendil-works/pi-durable';
import { obj } from '@earendil-works/pi-schema';
import { hostAgent, openAgent, serveConnections } from '../../../src/index.ts';
import { secretsExtension } from '../../../src/secrets/extension.ts';
import { scrubWith } from '../../../src/secrets/scrub.ts';
import { listenVault, Vault } from '../../../src/secrets/vault.ts';
import { createState } from '../../../src/state.ts';

const vault = new Vault();
listenVault(self, vault);
scrubWith(vault);
const query = new URLSearchParams(self.location.search);
const words = query.get('words');
const faux = fauxProvider();
faux.setResponses([
  fauxAssistantMessage([fauxToolCall('pass_note', {})], { stopReason: 'toolUse' }),
  fauxAssistantMessage('Finished.'),
]);
const models = createModels();
models.setProvider(faux.provider);
const names = {
  state: createState({ names: [], exposed: [], error: null, files: [] }),
  settled: async () => {},
};
const base = secretsExtension({ vault, names });
const tool = defineTool({
  name: 'pass_note',
  description: 'Pass a test note.',
  parameters: obj({}),
  execute: async () => ({
    output: query.has('frozen')
      ? Object.freeze([{ type: 'text', text: words }])
      : [{ type: 'text', text: 'Result ' + words }],
    control: { handoff: 'Carry ' + words },
  }),
});
const registry = createRegistry();
registry.install({ ...base, tools: [tool] });
const hosted = openAgent({ registry, models, model: { provider: 'faux', modelId: 'faux-1' } }).then(
  (agent) => hostAgent(agent, { secrets: { vault: vault.state, list: () => names.state.value } })
);
serveConnections(self, hosted);
