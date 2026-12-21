import { expireThread, titleFromText, type FailedApproach, type Person, type SessionRef, type Thread, WorkType } from './thread.js';

/**
 * Conversion from the v3 data format (sticky-note.json on the v3 data branch,
 * with transcripts/<session>.jsonl alongside) to v4 threads and transcripts.
 * Pure functions: the command does the reading and writing.
 */

const STATUS: Record<string, Thread['status']> = { open: 'active', active: 'active', stuck: 'stuck', stale: 'stale', closed: 'closed', expired: 'expired' };

const WORK_TYPES: Record<string, WorkType> = {
  feature: 'feature',
  bugfix: 'bugfix',
  'bug-fix': 'bugfix',
  refactor: 'refactor',
  docs: 'docs',
  test: 'test',
  chore: 'chore',
  investigation: 'investigation',
  debugging: 'investigation',
};

type V3 = Record<string, unknown>;

/** The thread objects in a v3 sticky-note.json. */
export function v3Threads(data: unknown): V3[] {
  const threads = (data as { threads?: unknown }).threads;
  return Array.isArray(threads) ? threads.filter((t): t is V3 => typeof t === 'object' && t !== null && typeof (t as V3).id === 'string') : [];
}

/** Convert one v3 thread. Expired v3 threads come across as tombstones, like v4's own gc does. */
export function convertV3Thread(raw: V3, now: Date): Thread {
  const createdAt = isoOr(raw.created_at, now.toISOString());
  const closedAt = isoOr(raw.closed_at, null);
  const updatedAt = isoOr(raw.last_activity_at, closedAt ?? createdAt);
  const author: Person = { name: str(raw.user) || 'unknown' };
  const narrative = uniqueJoin([str(raw.narrative), str(raw.handoff_summary), str(raw.last_note)]);
  const agent = str(raw.tool) || 'claude-code';

  const contributors = uniqueBy([author, ...strings(raw.contributors).map((name): Person => ({ name }))], (p) => p.name);
  const sessions: SessionRef[] = uniqueBy(strings(raw.related_session_ids), (s) => s).map((id) => ({
    id,
    agent,
    startedAt: createdAt,
    endedAt: closedAt,
    lastActiveAt: updatedAt,
  }));
  const failedApproaches: FailedApproach[] = strings(raw.failed_approaches).map((description) => ({ description, at: createdAt }));

  const thread: Thread = {
    schemaVersion: 1,
    id: str(raw.id),
    title: titleFromText(narrative || str(raw.id)),
    status: STATUS[str(raw.status)] ?? 'active',
    workType: WORK_TYPES[str(raw.work_type).toLowerCase()] ?? 'other',
    author,
    contributors,
    branch: str(raw.branch) || null,
    files: uniqueBy(strings(raw.files_touched), (f) => f),
    narrative,
    failedApproaches,
    sessions,
    commits: [],
    createdAt,
    updatedAt,
    closedAt,
  };
  return thread.status === 'expired' ? expireThread(thread, new Date(updatedAt)) : thread;
}

/** The session ids a v3 thread owns, so their transcripts can be attached to it. */
export function v3SessionIds(raw: V3): string[] {
  return uniqueBy(strings(raw.related_session_ids), (s) => s);
}

/**
 * Read one v3 transcript file: a wrapper object whose `transcript` field holds the raw JSONL.
 * Returns null if the file is not in that shape. Redacts it unless the v3 file says it already was.
 */
export function v3TranscriptContent(file: string, redact: (text: string) => string): string | null {
  let wrapper: { transcript?: unknown; redacted?: unknown };
  try {
    wrapper = JSON.parse(file) as typeof wrapper;
  } catch {
    return null;
  }
  if (typeof wrapper.transcript !== 'string') return null;
  return wrapper.redacted === true ? wrapper.transcript : redact(wrapper.transcript);
}

function str(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function strings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && s.trim() !== '').map((s) => s.trim()) : [];
}

function isoOr<T>(v: unknown, fallback: T): string | T {
  if (typeof v !== 'string') return fallback;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? fallback : new Date(ms).toISOString();
}

function uniqueJoin(parts: string[]): string {
  return [...new Set(parts.filter(Boolean))].join('\n\n');
}

function uniqueBy<T>(items: T[], key: (item: T) => string): T[] {
  const seen = new Map<string, T>();
  for (const item of items) if (!seen.has(key(item))) seen.set(key(item), item);
  return [...seen.values()];
}
