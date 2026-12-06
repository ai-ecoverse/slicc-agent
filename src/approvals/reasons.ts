export const EXPIRED = 'expired';

export const REASONS = {
  timeout: 'timeout',
  unknownTier: 'unknown-tier',
  unroutable: 'unroutable',
  unknownAnswer: 'unknown-answer',
  restart: 'restart',
  revoked: 'revoked',
  aborted: 'aborted',
  withdrawn: 'withdrawn',
  disconnected: 'disconnected',
  noScoop: 'no-scoop',
  scoopStopped: 'scoop-stopped',
  scoopAsked: 'scoop-asked',
  scoopUndecided: 'scoop-undecided',
  tooLong: 'too-long',
  unreadable: 'unreadable',
  scoopStale: 'scoop-stale',
  stopped: 'stopped',
} as const;
