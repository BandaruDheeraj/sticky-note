import { describe, expect, it } from 'vitest';
import { planRetention } from '../../src/core/retention.js';
import { mergeThreads } from '../../src/core/thread-merge.js';
import { closeThread, createThread, expireThread, heartbeat, markStale, recordActivity, resumeThread, type Thread } from '../../src/core/thread.js';

const author = { name: 'Alice', email: 'alice@example.com' };
const DAY = 86_400_000;
const now = new Date('2026-12-20T12:00:00Z');
const daysAgo = (n: number) => new Date(now.getTime() - n * DAY);

function thread(overrides: Partial<Thread> & { ageDays: number }): Thread {
  const t = createThread({ title: 'Fix login', author, branch: 'main', files: ['src/auth.ts'], narrative: 'Asked: fix login', now: daysAgo(overrides.ageDays) });
  return { ...t, updatedAt: daysAgo(overrides.ageDays).toISOString(), ...overrides };
}

describe('retention', () => {
  it('marks an open thread stale after staleDays of no activity', () => {
    const idle = thread({ ageDays: 20 });
    const plan = planRetention([idle], 14, now);
    expect(plan.stale.map((t) => [t.id, t.status])).toEqual([[idle.id, 'stale']]);
    expect(plan.expired).toEqual([]);
  });

  it('keeps a thread with a recent session heartbeat open, even if its own update is old', () => {
    const live = thread({
      ageDays: 30,
      sessions: [{ id: 's1', agent: 'claude-code', startedAt: daysAgo(30).toISOString(), endedAt: null, lastActiveAt: daysAgo(0).toISOString() }],
    });
    expect(planRetention([live], 14, now).stale).toEqual([]);
  });

  it('expires a closed thread after staleDays and leaves only identity behind', () => {
    const old = { ...closeThread(thread({ ageDays: 30 }), { now: daysAgo(20) }) };
    const [tomb] = planRetention([old], 14, now).expired;
    expect(tomb).toMatchObject({ id: old.id, status: 'expired', title: '(expired)', files: [], narrative: '', sessions: [], contributors: [old.author] });
    expect(tomb!.author).toEqual(old.author);
  });

  it('keeps recently closed threads and never expires stale ones on its own', () => {
    const recentlyClosed = closeThread(thread({ ageDays: 3 }), { now: daysAgo(3) });
    const stale = markStale(thread({ ageDays: 40 }), 14, now);
    const plan = planRetention([recentlyClosed, stale], 14, now);
    expect(plan.expired).toEqual([]);
    expect(plan.stale).toEqual([]);
  });

  it('reopens a stale thread on resume, and an expired one is never reopened by merge', () => {
    const stale = markStale(thread({ ageDays: 40 }), 14, now);
    const resumed = resumeThread(stale, { id: 's2', agent: 'claude-code', startedAt: now.toISOString() }, now);
    expect(resumed.status).toBe('active');

    const expired = expireThread(thread({ ageDays: 40 }), now);
    const live = thread({ ageDays: 0, files: ['src/other.ts'], narrative: 'more notes' });
    const merged = mergeThreads({ ...expired, id: live.id }, live);
    expect(merged.status).toBe('expired');
    expect(merged.files).toEqual([]);
    expect(merged.narrative).toBe('');
  });

  it('keeps stuck threads stuck, so they stay in the needs-help views', () => {
    const stuck = { ...thread({ ageDays: 40 }), status: 'stuck' as const };
    expect(planRetention([stuck], 14, now).stale).toEqual([]);
    expect(markStale(stuck, 14, now)).toBe(stuck);
  });

  it('does not expire a closed thread while a session is still heartbeating into it', () => {
    const closed = closeThread(thread({ ageDays: 30 }), { now: daysAgo(30) });
    const withLiveSession = {
      ...closed,
      sessions: [{ id: 's1', agent: 'claude-code', startedAt: daysAgo(30).toISOString(), endedAt: null, lastActiveAt: daysAgo(0).toISOString() }],
    };
    expect(planRetention([withLiveSession], 14, now).expired).toEqual([]);
  });

  it('closes an idle thread that changed nothing after a day, and leaves the rest alone', () => {
    const empty = thread({ ageDays: 2, files: [] });
    const fresh = thread({ ageDays: 0, files: [] });
    const withFailure = thread({ ageDays: 2, files: [], failedApproaches: [{ description: 'npm test', reason: 'boom', at: daysAgo(2).toISOString() }] });
    const stuck = { ...thread({ ageDays: 2, files: [] }), status: 'stuck' as const };
    const staleEmpty = { ...thread({ ageDays: 20, files: [] }), status: 'stale' as const };
    const plan = planRetention([empty, fresh, withFailure, stuck, staleEmpty], 14, now);
    expect(plan.closed.map((t) => t.id)).toEqual([empty.id, staleEmpty.id]);
    expect(plan.closed[0]).toMatchObject({ status: 'closed', closedAt: now.toISOString() });
    expect(plan.closed[0]!.narrative).toContain('Closed automatically');
    expect(plan.stale).toEqual([]);
  });

  it('keeps an empty thread open when its session ran long, since shell work is not tracked', () => {
    const long = thread({
      ageDays: 3,
      files: [],
      sessions: [{ id: 's1', agent: 'claude-code', startedAt: daysAgo(4).toISOString(), endedAt: null, lastActiveAt: daysAgo(3).toISOString() }],
    });
    const short = thread({
      ageDays: 3,
      files: [],
      sessions: [{ id: 's2', agent: 'claude-code', startedAt: daysAgo(3).toISOString(), endedAt: null, lastActiveAt: new Date(daysAgo(3).getTime() + 5 * 60_000).toISOString() }],
    });
    expect(planRetention([long, short], 14, now).closed.map((t) => t.id)).toEqual([short.id]);
  });

  it('refuses to record work on a tombstone', () => {
    const tomb = expireThread(thread({ ageDays: 40 }), now);
    expect(recordActivity(tomb, { files: ['x.ts'], person: author, now })).toBe(tomb);
    expect(heartbeat(tomb, 's9', { commits: ['abc'], now })).toBe(tomb);
  });
});
