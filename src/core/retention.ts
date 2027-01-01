import { closeThread, DAY_MS, expireThread, isOpen, lastActivityAt, markStale, type Thread } from './thread.js';

/** A thread that changed nothing (no files, commits or failed approaches) is closed after this long idle. */
export const EMPTY_CLOSE_MS = DAY_MS;
/**
 * ...but only if every session on it was short. Shell commands and other tools change files
 * without being tracked, so a long session with no recorded files may still have done real work.
 */
export const SHORT_SESSION_MS = 30 * 60_000;
export const EMPTY_CLOSE_NOTE = 'Closed automatically: a short session with no files or commits, and no activity for a day.';

/**
 * What retention would change: open threads gone idle become stale, idle threads that left nothing
 * behind are closed, and closed threads that aged out become tombstones.
 */
export interface RetentionPlan {
  stale: Thread[];
  closed: Thread[];
  expired: Thread[];
}

/**
 * Stale, close and expiry are all measured from last activity, so an active
 * session (heartbeat) keeps its thread out of retention. Stale threads never expire
 * on their own: they stay visible until someone closes or resumes them.
 * Stuck threads are never marked stale or closed.
 */
export function planRetention(threads: Thread[], staleDays: number, now: Date): RetentionPlan {
  const plan: RetentionPlan = { stale: [], closed: [], expired: [] };
  const cutoff = now.getTime() - staleDays * DAY_MS;
  for (const thread of threads) {
    if (thread.status === 'expired') continue;
    if (isEmpty(thread) && (thread.status === 'active' || thread.status === 'stale') && now.getTime() - lastActivityAt(thread) >= EMPTY_CLOSE_MS) {
      plan.closed.push(closeThread(thread, { summary: EMPTY_CLOSE_NOTE, now }));
    } else if (isOpen(thread)) {
      const stale = markStale(thread, staleDays, now);
      if (stale !== thread) plan.stale.push(stale);
    } else if (thread.status === 'closed') {
      // Closed threads age from the later of the close and any session still heartbeating into them.
      const lastSign = Math.max(thread.closedAt ? Date.parse(thread.closedAt) : 0, lastActivityAt(thread));
      if (lastSign < cutoff) plan.expired.push(expireThread(thread, now));
    }
  }
  return plan;
}

/** Nothing a teammate could learn from: no files touched, no commits, no failed approaches, and only short sessions. */
function isEmpty(thread: Thread): boolean {
  const short = thread.sessions.every((s) => {
    const end = s.endedAt ?? s.lastActiveAt ?? thread.updatedAt;
    return Date.parse(end) - Date.parse(s.startedAt) <= SHORT_SESSION_MS;
  });
  return short && thread.files.length === 0 && thread.commits.length === 0 && thread.failedApproaches.length === 0;
}
