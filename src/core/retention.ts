import { DAY_MS, expireThread, isOpen, lastActivityAt, markStale, type Thread } from './thread.js';

/** What `gc` would change: open threads gone idle become stale, closed threads that aged out become tombstones. */
export interface RetentionPlan {
  stale: Thread[];
  expired: Thread[];
}

/**
 * Stale and expiry are both measured in days since last activity, so an active
 * session (heartbeat) keeps its thread out of gc. Stale threads never expire
 * on their own: they stay visible until someone closes or resumes them.
 * Stuck threads are never marked stale.
 */
export function planRetention(threads: Thread[], staleDays: number, now: Date): RetentionPlan {
  const plan: RetentionPlan = { stale: [], expired: [] };
  const cutoff = now.getTime() - staleDays * DAY_MS;
  for (const thread of threads) {
    if (thread.status === 'expired') continue;
    if (isOpen(thread)) {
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
