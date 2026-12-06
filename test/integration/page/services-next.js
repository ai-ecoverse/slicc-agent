import {
  CONTROL_READS,
  CONTROL_METHODS as controlMethods,
  CONTRACTS as current,
  AgentControl as currentControl,
  AgentSettings as currentSettings,
  AgentTranscript as currentTranscript,
  OWNER_DEVICE_METHODS,
  OWNER_SETTINGS_METHODS,
  SETTINGS_MEMBER,
  SETTINGS_METHODS,
  transcriptMember,
  TRANSCRIPT_STATES as transcriptStates,
} from '../../../src/services.ts';
import { contract, fingerprints, historyOf } from '../../../src/serving.ts';
import { CHORD_PROTOCOL, WIRE } from '../../../src/wire.ts';

export * from '../../../src/services.ts';

const previous = new URLSearchParams(globalThis.location.search).has('control-v1');
export const CONTROL_METHODS = previous
  ? controlMethods.filter((name) => !['changeAcceptHandle', 'changeRevertHandle'].includes(name))
  : [...controlMethods, 'echo'];

export const AgentControl = previous
  ? historyOf(currentControl)[0]
  : contract(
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
        variants: { control: ['drive'], view: [] },
      },
      { added: { 2: ['changeAcceptHandle', 'changeRevertHandle'], 3: ['echo'] } }
    );

const follower = typeof window === 'object';

export const TRANSCRIPT_STATES = follower ? [...transcriptStates, 'extra'] : transcriptStates;

export const AgentTranscript = follower
  ? contract(
      'slicc.agent.transcript',
      {
        state: TRANSCRIPT_STATES.map(transcriptMember),
        seats: { owner: [], control: [], view: [] },
        variants: { transcript: [] },
      },
      { added: { 2: ['extra'] } }
    )
  : currentTranscript;

export const AgentSettings = previous
  ? currentSettings
  : contract(
      'slicc.agent.settings',
      {
        state: [SETTINGS_MEMBER],
        methods: OWNER_SETTINGS_METHODS,
        ticks: {
          accounts: { gives: SETTINGS_METHODS },
          servers: { gives: ['addServer', 'removeServer', 'refusals', 'accounts'] },
        },
        seats: { owner: ['servers'], control: ['accounts'], view: [] },
        variants: { owner: ['servers'], settings: ['accounts'], view: [] },
      },
      { since: 2 }
    );

const AgentExtra = contract('slicc.agent.extra', {
  methods: ['ping'],
  seats: { owner: [], control: [], view: [] },
  variants: { extra: [] },
});

const replaced = new Map(
  [AgentControl, AgentTranscript, AgentSettings].map((made) => [made.name, made])
);

export const CONTRACTS = [...current.map((made) => replaced.get(made.name) ?? made), AgentExtra];

export const CONTRACT_PRINTS = fingerprints(CONTRACTS);

export const helloOf = (server) => ({
  wire: WIRE,
  chord: CHORD_PROTOCOL,
  contracts: CONTRACT_PRINTS,
  ...(server === undefined ? {} : { server }),
});
