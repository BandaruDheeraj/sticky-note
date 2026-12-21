import type { FailedApproach } from '../core/thread.js';
import type { SessionState } from '../core/session.js';

/**
 * Stuck detection and failed-approach capture from failing tool calls.
 *
 * Rule for "stuck", kept conservative on purpose: the same command fails
 * STUCK_REPEAT_THRESHOLD times in a row, with no file edit in between. A
 * single failure never marks a thread stuck, and any successful edit starts a
 * new streak. Stuck clears when the session edits again or the thread is
 * resumed. Detection cannot see an agent "giving up" in words, so it does not
 * try to; repeated failure is the signal we trust.
 */

/** Consecutive failures of the same command (with no edit in between) that mark the thread stuck. */
export const STUCK_REPEAT_THRESHOLD = 3;
/** Failed approaches recorded per session, so one long debugging session cannot flood the thread. */
export const MAX_FAILURES_PER_SESSION = 5;
/** Commands tracked for streaks at once; the oldest is dropped past this, so the session file stays small. */
export const MAX_TRACKED_COMMANDS = 20;
export const MAX_DESCRIPTION_CHARS = 150;
export const MAX_REASON_CHARS = 200;

/** The failure fields of a session, which these rules read and write. */
export type FailureFields = Pick<SessionState, 'failureCounts' | 'failuresRecorded' | 'pendingFailures' | 'pendingStatus' | 'stuckMarked'>;

export interface FailureInput {
  toolName: string;
  toolInput: Record<string, unknown>;
  error: string;
  at: string;
}

export interface FailureStep {
  state: FailureFields;
  /** Set on the failure that reaches the threshold, so the person is told once. */
  becameStuck?: { description: string };
}

/** A user rejecting a tool call or stopping it is their choice, not a failed approach. */
export function isUserStop(error: string, interrupted: boolean): boolean {
  if (interrupted) return true;
  const msg = error.toLowerCase();
  return (
    msg.includes('blocked by the user') ||
    msg.includes('user rejected') ||
    msg.includes('permission denied by user') ||
    msg.includes('tool was blocked') ||
    msg.includes("doesn't want to proceed")
  );
}

/** Streak key: the tool plus its command, whitespace-normalized, so reruns of one command match. */
export function failureSignature(toolName: string, toolInput: Record<string, unknown>): string {
  const command = typeof toolInput.command === 'string' ? toolInput.command : JSON.stringify(toolInput);
  return `${toolName}\0${command.replace(/\s+/g, ' ').trim().slice(0, 300)}`;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/**
 * Record one failing tool call. `clean` is applied to the text before it is
 * stored (secret redaction, when enabled); truncation happens after, so a
 * secret cut at the boundary cannot slip through unredacted.
 */
export function recordFailure(state: FailureFields, failure: FailureInput, clean: (text: string) => string): FailureStep {
  const signature = failureSignature(failure.toolName, failure.toolInput);
  const counts: Record<string, number> = { ...state.failureCounts, [signature]: (state.failureCounts[signature] ?? 0) + 1 };
  const keys = Object.keys(counts);
  if (keys.length > MAX_TRACKED_COMMANDS) delete counts[keys[0]!];

  const streak = counts[signature]!;
  const command = typeof failure.toolInput.command === 'string' ? failure.toolInput.command : failure.toolName;
  const description = truncate(clean(`${failure.toolName}: ${command}`), MAX_DESCRIPTION_CHARS);

  // Record the first failure of each streak only: a rerun of the same failure is the same approach failing again.
  let pendingFailures = state.pendingFailures;
  let failuresRecorded = state.failuresRecorded;
  if (streak === 1 && failuresRecorded < MAX_FAILURES_PER_SESSION) {
    const reason = failure.error.replace(/\s+/g, ' ').trim();
    const approach: FailedApproach = {
      description,
      ...(reason && { reason: truncate(clean(reason), MAX_REASON_CHARS) }),
      at: failure.at,
    };
    pendingFailures = [...pendingFailures, approach];
    failuresRecorded += 1;
  }

  const stuck = streak === STUCK_REPEAT_THRESHOLD;
  return {
    state: {
      ...state,
      failureCounts: counts,
      failuresRecorded,
      pendingFailures,
      pendingStatus: streak >= STUCK_REPEAT_THRESHOLD ? 'stuck' : state.pendingStatus,
    },
    ...(stuck && { becameStuck: { description } }),
  };
}

/**
 * A successful edit is new work. It ends every failure streak, and clears a
 * stuck verdict this session reached: a stuck it set is moved back to active,
 * and one still pending is cancelled before it is written.
 */
export function recordProgress(state: FailureFields): FailureFields {
  let pendingStatus = state.pendingStatus;
  if (state.stuckMarked) pendingStatus = 'active';
  else if (pendingStatus === 'stuck') pendingStatus = null;
  return { ...state, failureCounts: {}, pendingStatus };
}
