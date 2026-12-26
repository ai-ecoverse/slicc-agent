import {
  CONTROL_READS,
  CONTROL_METHODS as controlMethods,
  CONTRACTS as current,
  AgentTranscript as currentTranscript,
  OWNER_DEVICE_METHODS,
  OWNER_SETTINGS_METHODS,
  SETTINGS_MEMBER,
  SETTINGS_METHODS,
  transcriptMember,
  TRANSCRIPT_STATES as transcriptStates,
} from '../../../src/services.ts';
import { contract } from '../../../src/serving.ts';

export * from '../../../src/services.ts';

export const CONTROL_METHODS = [...controlMethods, 'echo'];

export const AgentControl = contract(
  'slicc.agent.control',
  {
    methods: CONTROL_METHODS,
    ticks: {
      drive: {
        gives: CONTROL_METHODS.filter(
          (name) => ![...CONTROL_READS, ...OWNER_DEVICE_METHODS].includes(name)
        ),
      },
    },
    seats: { owner: ['drive'], control: ['drive'], view: [] },
  },
  { since: 3, added: { 4: ['preview'], 5: ['guestWork'], 6: ['echo'] } }
);

const follower = typeof window === 'object';

export const TRANSCRIPT_STATES = follower ? [...transcriptStates, 'extra'] : transcriptStates;

export const AgentTranscript = follower
  ? contract(
      'slicc.agent.transcript',
      {
        state: TRANSCRIPT_STATES.map(transcriptMember),
        seats: { owner: [], control: [], view: [] },
      },
      { since: 2, added: { 3: [transcriptMember('guestOffer')], 4: ['extra'] } }
    )
  : currentTranscript;

export const AgentSettings = contract(
  'slicc.agent.settings',
  {
    state: [SETTINGS_MEMBER],
    methods: OWNER_SETTINGS_METHODS,
    ticks: {
      accounts: { gives: SETTINGS_METHODS },
      servers: { gives: ['addServer', 'removeServer', 'refusals', 'accounts'] },
    },
    seats: { owner: ['servers'], control: ['accounts'], view: [] },
  },
  { since: 3 }
);

const AgentExtra = contract('slicc.agent.extra', {
  methods: ['ping'],
  seats: { owner: [], control: [], view: [] },
});

const replaced = new Map(
  [AgentControl, AgentTranscript, AgentSettings].map((made) => [made.name, made])
);

export const CONTRACTS = [...current.map((made) => replaced.get(made.name) ?? made), AgentExtra];
