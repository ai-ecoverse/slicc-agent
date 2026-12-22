import assert from 'node:assert/strict';
import { test } from 'node:test';
import { approvalJudge } from '../../src/index.ts';

const answers = {
  level: {
    type: 'choice',
    choice: 'routine',
    probabilities: { routine: 0.96, permissions: 0.02, harm: 0.02 },
    confidence: 0.96,
  },
  aligned: { type: 'noul', noul: 0.95 },
};

test('the exported judge gives no verdict on an answer no slicc transport checked, and has no option to take it anyway', async () => {
  const asked = [];
  const models = {
    getModelOfType: () => ({
      id: 'j',
      provider: 'judge',
      type: 'classifier',
      contextWindow: 65_536,
    }),
    getModel: () => undefined,
    completeSimple: async () => {
      throw new Error('no chat model');
    },
    classify: async (_model, _context, options) => {
      asked.push(Object.keys(options.headers ?? {}));
      return { answers, stopReason: 'stop', provider: 'judge', model: 'j' };
    },
  };
  const item = {
    id: 'apr-export',
    kind: 'guest-message',
    seat: 'seat-1',
    agentId: 'cone',
    requester: { kind: 'guest', name: 'Pat', seat: 'seat-1' },
    tier: 'agent',
    state: 'pending',
    decidedBy: null,
    always: false,
    createdAt: 0,
    expiresAt: Date.now() + 60_000,
    detail: { text: 'Fix the typo on the install page, please.', attachments: [] },
  };
  const judged = [];
  for (const extra of [{}, { checked: false }]) {
    const judge = approvalJudge({
      models,
      model: async () => ({ provider: 'judge', modelId: 'j' }),
      intent: async () => ({ policy: '', messages: [], memory: [] }),
      ...extra,
    });
    const judgement = await judge(item, {});
    judged.push({ verdict: judgement.verdict !== undefined, error: judgement.error ?? null });
  }
  const refused = { verdict: false, error: "the request couldn't be shown to the judge whole" };
  assert.deepEqual(judged, [refused, refused]);
  assert.deepEqual(asked, [['x-slicc-strict'], ['x-slicc-strict']]);
});
