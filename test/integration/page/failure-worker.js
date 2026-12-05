import { createModels } from '@earendil-works/pi-ai/models';
import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import { createRegistry, defineExtension, section } from '@earendil-works/pi-durable';
import { hostAgent, openAgent, serveConnections } from '../../../src/index.ts';
import { secretsExtension } from '../../../src/secrets/extension.ts';
import { scrubWith } from '../../../src/secrets/scrub.ts';
import { listenVault, Vault } from '../../../src/secrets/vault.ts';
import { createState } from '../../../src/state.ts';

const vault = new Vault();
listenVault(self, vault);
scrubWith(vault);
const query = new URLSearchParams(self.location.search);
const faux = fauxProvider();
faux.setResponses(
  query.getAll('step').map((step) => {
    const { error, answer } = JSON.parse(step);
    return error
      ? fauxAssistantMessage([], { stopReason: 'error', errorMessage: error })
      : fauxAssistantMessage(answer);
  })
);
const models = createModels();
models.setProvider(faux.provider);
const names = {
  state: createState({ names: [], exposed: [], error: null, files: [] }),
  settled: async () => {},
};
const registry = createRegistry();
registry.install(secretsExtension({ vault, names }));
const broken = query.get('section');
if (broken)
  registry.install(
    defineExtension({
      name: 'broken-notes',
      sections: [
        section('notes', () => {
          throw new Error(broken);
        }),
      ],
    })
  );
const hosted = openAgent({
  registry,
  models,
  model: { provider: 'faux', modelId: 'faux-1' },
  settings: { retry: { maxRetries: 1, baseDelayMs: 600000, maxAgentDelayMs: 600000 } },
}).then((agent) =>
  hostAgent(agent, { secrets: { vault: vault.state, list: () => names.state.value } })
);
serveConnections(self, hosted);
