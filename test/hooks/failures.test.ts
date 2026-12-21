import { describe, expect, it } from 'vitest';
import {
  isUserStop,
  MAX_DESCRIPTION_CHARS,
  MAX_FAILURES_PER_SESSION,
  MAX_REASON_CHARS,
  MAX_TRACKED_COMMANDS,
  recordFailure,
  recordProgress,
  STUCK_REPEAT_THRESHOLD,
  type FailureFields,
  type FailureInput,
} from '../../src/hooks/failures.js';
import { redactSecrets } from '../../src/core/redact.js';

const AT = '2026-12-01T10:00:00.000Z';
const fresh = (): FailureFields => ({ failureCounts: {}, failuresRecorded: 0, pendingFailures: [], pendingStatus: null, stuckMarked: false });
const bash = (command: string, error = 'Exit code 1\nFAIL parser.test.ts'): FailureInput => ({
  toolName: 'Bash',
  toolInput: { command },
  error,
  at: AT,
});
const plain = (text: string) => text;

/** Run failures through the rule, threading state the way the session file does. */
function run(failures: FailureInput[], start = fresh(), clean = plain) {
  let state = start;
  const becameStuck: number[] = [];
  failures.forEach((f, i) => {
    const step = recordFailure(state, f, clean);
    state = step.state;
    if (step.becameStuck) becameStuck.push(i);
  });
  return { state, becameStuck };
}

describe('stuck detection rule', () => {
  it('does not mark stuck on a single failure, but records it as a failed approach', () => {
    const { state, becameStuck } = run([bash('npm test -- parser')]);
    expect(becameStuck).toEqual([]);
    expect(state.pendingStatus).toBeNull();
    expect(state.pendingFailures).toEqual([{ description: 'Bash: npm test -- parser', reason: 'Exit code 1 FAIL parser.test.ts', at: AT }]);
  });

  it('marks stuck when the same command fails STUCK_REPEAT_THRESHOLD times in a row, on that failure only', () => {
    expect(STUCK_REPEAT_THRESHOLD).toBe(3);
    const { state, becameStuck } = run([bash('npm test'), bash('npm test'), bash('npm test'), bash('npm test')]);
    expect(becameStuck).toEqual([2]);
    expect(state.pendingStatus).toBe('stuck');
  });

  it('treats reruns with different whitespace as the same command', () => {
    const { becameStuck } = run([bash('npm  test'), bash('npm test'), bash('  npm test ')]);
    expect(becameStuck).toEqual([2]);
  });

  it('does not add up failures of different commands', () => {
    const { state, becameStuck } = run([bash('npm test'), bash('npm run lint'), bash('npm test'), bash('npm run lint')]);
    expect(becameStuck).toEqual([]);
    expect(state.pendingStatus).toBeNull();
    expect(state.pendingFailures).toHaveLength(2); // one per distinct command streak
  });

  it('starts a new streak after an edit, so edits between failures do not count as repeats', () => {
    const first = run([bash('npm test'), bash('npm test')]).state;
    const afterEdit = recordProgress(first);
    expect(afterEdit.failureCounts).toEqual({});
    const { becameStuck } = run([bash('npm test')], afterEdit);
    expect(becameStuck).toEqual([]);
  });

  it('does not count a user rejection or interrupt as a failure', () => {
    expect(isUserStop("The user doesn't want to proceed with this tool use.", false)).toBe(true);
    expect(isUserStop('Tool was blocked by the user', false)).toBe(true);
    expect(isUserStop('Exit code 1', true)).toBe(true);
    expect(isUserStop('Exit code 1\nFAIL parser.test.ts', false)).toBe(false);
  });
});

describe('recordProgress', () => {
  it('cancels a stuck verdict that has not been written yet', () => {
    const stuckPending = run([bash('npm test'), bash('npm test'), bash('npm test')]).state;
    expect(stuckPending.pendingStatus).toBe('stuck');
    expect(recordProgress(stuckPending)).toMatchObject({ pendingStatus: null, failureCounts: {} });
  });

  it('moves a stuck this session set back to active', () => {
    const written = { ...run([bash('npm test')]).state, stuckMarked: true, pendingStatus: null };
    expect(recordProgress(written)).toMatchObject({ pendingStatus: 'active', stuckMarked: true });
  });

  it('leaves the status alone when nothing was marked', () => {
    const state = fresh();
    expect(recordProgress(state)).toEqual(state);
  });
});

describe('bounds and redaction', () => {
  it('caps recorded failed approaches per session', () => {
    const many = Array.from({ length: MAX_FAILURES_PER_SESSION + 3 }, (_, i) => bash(`npm run step-${i}`));
    const { state, becameStuck } = run(many);
    expect(state.pendingFailures).toHaveLength(MAX_FAILURES_PER_SESSION);
    expect(state.failuresRecorded).toBe(MAX_FAILURES_PER_SESSION);
    expect(becameStuck).toEqual([]);
  });

  it('caps the length of the description and the reason', () => {
    const { state } = run([bash('x'.repeat(1000), 'boom '.repeat(500))]);
    const [approach] = state.pendingFailures;
    expect(approach!.description.length).toBeLessThanOrEqual(MAX_DESCRIPTION_CHARS);
    expect(approach!.reason!.length).toBeLessThanOrEqual(MAX_REASON_CHARS);
  });

  it('keeps the streak table bounded', () => {
    const many = Array.from({ length: MAX_TRACKED_COMMANDS + 5 }, (_, i) => bash(`cmd ${i}`));
    const { state } = run(many);
    expect(Object.keys(state.failureCounts)).toHaveLength(MAX_TRACKED_COMMANDS);
  });

  it('passes the description and reason through the cleaner, so secrets are redacted', () => {
    const secret = bash('API_KEY=supersecretvalue123 npm test', 'auth failed for token: abc123secretvalue');
    const { state } = run([secret], fresh(), redactSecrets);
    const [approach] = state.pendingFailures;
    expect(approach!.description).not.toContain('supersecretvalue123');
    expect(approach!.description).toContain('[REDACTED]');
    expect(approach!.reason).not.toContain('abc123secretvalue');
  });
});
