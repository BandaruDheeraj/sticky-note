import type { AuditEntry, AuditLog } from '../audit.js';
import type { ClaimSet } from '../claim.js';
import type { Person, Thread, ThreadStatus } from '../thread.js';

export interface ThreadFilter {
  status?: ThreadStatus | ThreadStatus[];
  author?: string;
}

export interface SyncResult {
  /** Why nothing was synced, if nothing was. */
  skipped?: 'no-remote';
  /** Commits pulled from the remote. */
  pulled: number;
  /** Commits pushed to the remote. */
  pushed: number;
  /** Threads edited on both sides and merged automatically. */
  merged: number;
  /** Ids of live threads replaced by a teammate's expiry tombstone; their unsynced changes were dropped. */
  discarded: string[];
}

export interface StoreStatus {
  backend: string;
  location: string;
  head: string | null;
  remote: string | null;
  /** Local commits not yet on the remote's last-fetched state. */
  ahead: number | null;
  behind: number | null;
}

/** One captured session transcript: the raw agent JSONL for a session that worked on a thread. */
export interface TranscriptRef {
  threadId: string;
  sessionId: string;
}

export interface InvalidRecord {
  file: string;
  error: string;
}

/**
 * Storage backend for threads. The git data branch is the default; a
 * Cloudflare backend can implement the same contract later.
 */
export interface ThreadStore {
  /** Idempotent: prepare storage so reads and writes work. */
  init(): Promise<void>;
  list(filter?: ThreadFilter): Promise<{ threads: Thread[]; invalid: InvalidRecord[] }>;
  /** Look up by full id or unique id prefix. */
  get(idOrPrefix: string): Promise<Thread | null>;
  save(thread: Thread, message?: string): Promise<void>;
  /** Every person's claims (one set per person). */
  listClaims(): Promise<ClaimSet[]>;
  /** Replace one person's claims. */
  saveClaims(set: ClaimSet, message?: string): Promise<void>;
  /** Every person's audit log. */
  listAudit(): Promise<AuditLog[]>;
  /** Append one entry to `actor`'s audit log. */
  appendAudit(actor: Person, entry: Omit<AuditEntry, 'at'> & { at?: string }, message?: string): Promise<void>;
  /** Store a session's transcript (raw text). Replaces any earlier copy for the same session. */
  saveTranscript(threadId: string, sessionId: string, content: string, message?: string): Promise<void>;
  listTranscripts(threadId?: string): Promise<TranscriptRef[]>;
  readTranscript(ref: TranscriptRef): Promise<string>;
  /** Delete every transcript of a thread. Only for retention (gc), never for ordinary edits. */
  removeTranscripts(threadId: string, message?: string): Promise<void>;
  /** Delete all threads and transcripts, and the audit trail unless `keepAudit`. Destructive; the caller must confirm. */
  wipe(opts: { keepAudit: boolean }, message?: string): Promise<void>;
  sync(): Promise<SyncResult>;
  status(): Promise<StoreStatus>;
}

export class AmbiguousIdError extends Error {
  constructor(readonly prefix: string, readonly matches: string[]) {
    super(`Thread id "${prefix}" is ambiguous; matches: ${matches.join(', ')}`);
    this.name = 'AmbiguousIdError';
  }
}

export class SyncConflictError extends Error {
  constructor(detail: string) {
    super(`Could not merge remote thread data: ${detail}`);
    this.name = 'SyncConflictError';
  }
}

export function matchesFilter(thread: Thread, filter: ThreadFilter = {}): boolean {
  if (filter.status) {
    const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
    if (!statuses.includes(thread.status)) return false;
  }
  if (filter.author) {
    const needle = filter.author.toLowerCase();
    const people = [thread.author, ...thread.contributors];
    if (!people.some((p) => p.name.toLowerCase() === needle || p.email?.toLowerCase() === needle)) return false;
  }
  return true;
}
