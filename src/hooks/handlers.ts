import type { Config } from '../core/config.js';
import { provisionTeamEnvironment } from '../core/environment.js';
import { redactSecrets } from '../core/redact.js';
import { SessionState, type SessionStore } from '../core/session.js';
import type { ThreadStore } from '../core/store/thread-store.js';
import type { ActiveClaim } from '../core/claim.js';
import { addNotes, createThread, endSession, heartbeat, recordActivity, resumeThread, titleFromText, type Person, type Thread } from '../core/thread.js';
import { isUserStop, recordFailure, recordProgress, STUCK_REPEAT_THRESHOLD } from './failures.js';
import {
  BACKGROUND_SYNC_INTERVAL_MS,
  HISTORY_LIMIT,
  PROMPT_LIMIT,
  PROMPT_MIN_SCORE,
  SESSION_START_LIMIT,
  SESSION_START_MIN_SCORE,
} from '../surfacing/policy.js';
import { fileHistory, overlapsFor } from '../surfacing/queries.js';
import { isLive, rankThreads, type RankedThread } from '../surfacing/relevance.js';
import { renderClaimWarning, renderContext, renderOverlapWarning, renderResume } from '../surfacing/render.js';
import { editedFiles, touchedFiles } from './edited-files.js';
import type { HookEvent, HookResult } from './events.js';

/** Above this many changed files in a checkout, git status isn't used to credit files. */
const MAX_TRACKED_CHANGES = 2000;

/** How much of a long first prompt is kept in the thread's notes. */
const MAX_PROMPT_NOTE = 500;

export interface HookDeps {
  store: ThreadStore;
  sessions: SessionStore;
  identity: Person;
  repoRoot: string;
  /** Roots of the repo's other worktrees (not the data worktree), so edits made there count too. */
  otherWorktrees(): Promise<string[]>;
  /** Repo paths with uncommitted changes (incl. untracked) in the checkout at `root`; null if git fails. */
  changedFiles(root: string): Promise<string[] | null>;
  /** Files changed by these commits. */
  commitFiles(commits: string[]): Promise<string[]>;
  currentBranch(): Promise<string | null>;
  /** Start a detached sync so hooks never wait on the network. */
  syncInBackground(): void;
  /** Read and clear a pending `sticky-note resume` intent, if any, for this repo. */
  consumeResumeIntent(): Promise<string | null>;
  /** Current HEAD commit, or null in a repo with no commits. */
  head(): Promise<string | null>;
  /** My commits in base..HEAD (for attributing commits to the session's thread). */
  myCommitsSince(base: string): Promise<string[]>;
  /** Recent commits that changed `file`. */
  fileCommits(file: string): Promise<string[]>;
  /** Read a file the agent wrote (e.g. its transcript); null if it can't be read. */
  readFile(file: string): Promise<string | null>;
  config: Config;
  now(): Date;
  log(message: string): Promise<void>;
}

/**
 * What each event does. Only turn-end and session-end write to git; the others
 * update the local session file and read threads, so they stay fast.
 *  - session-start: remember the session, start a sync, show stuck/live/branch work
 *                   (or, if `sticky-note resume` was run, attach to that thread instead)
 *  - prompt:        plan the thread on the first prompt; show threads related to the prompt
 *                   (or attach to a resumed thread, including mid-session)
 *  - tool-before:   before an edit, warn once per file about teammates' claims or open threads on it,
 *                   and show the file's history the first time it's touched
 *  - tool-used:     note edited files; after a read, show the file's history on first touch
 *  - tool-failed:   note a failed approach; mark the thread stuck after a repeated failure (see failures.ts)
 *  - turn-end:      commit the planned thread, noted files and failures, heartbeat + new commits;
 *                   background sync (at once for a new thread, else throttled)
 *  - session-end:   flush, mark the session ended, forget it, and sync
 */
export async function handleHookEvent(event: HookEvent, deps: HookDeps): Promise<HookResult> {
  const result = await dispatch(event, deps);
  if (!result.context) return result;
  return { ...result, context: capToBudget(result.context, deps.config.injectTokenBudget) };
}

async function dispatch(event: HookEvent, deps: HookDeps): Promise<HookResult> {
  switch (event.kind) {
    case 'session-start': {
      // Team environment sync; a failure is logged and never stops the session.
      const envReport = await provisionTeamEnvironment(deps.repoRoot).catch((err: Error) => deps.log(`environment not provisioned: ${err.message}`).then(() => null));
      const pending = envReport?.pendingApproval.length ?? 0;
      const envNotice = pending ? `sticky-note: ${pending} team permission rule(s) wait for your approval. Run "sticky-note env approve-permissions".` : undefined;
      deps.syncInBackground();
      const result = await deps.sessions.update<HookResult>(event.sessionId, async (cur) => {
        const base = cur ?? freshSession(event, deps);
        let state: SessionState = { ...base, baseHead: base.baseHead ?? (await deps.head()), lastSyncAt: deps.now().toISOString() };
        // Baseline, so changes already present when the session starts aren't credited to it.
        state = await noteChangedFiles(state, deps);

        const resumed = await tryResume(state, deps);
        if (resumed) {
          state = resumed.state;
          return { next: state, result: { context: renderResume(resumed.thread, deps.now()), notice: resumeNotice(resumed.thread) } };
        }

        const { threads } = await deps.store.list();
        const selected = rankThreads(threads, {
          me: deps.identity,
          branch: await deps.currentBranch(),
          excludeThreadIds: ownThreadIds(state),
          now: deps.now(),
        })
          .filter((r) => r.score >= SESSION_START_MIN_SCORE)
          .slice(0, SESSION_START_LIMIT);
        const context = [conventionsBlock(deps.config.conventions), renderContext('Team activity in this repo:', selected, deps.now())]
          .filter(Boolean)
          .join('\n\n');
        return {
          next: markSurfaced(state, selected),
          result: { context: context || undefined, notice: summarize(selected, deps.now()) },
        };
      });
      return envNotice ? { ...result, notice: [envNotice, result.notice].filter(Boolean).join(' ') } : result;
    }

    case 'prompt':
      return deps.sessions.update<HookResult>(event.sessionId, async (cur) => {
        let state = cur ?? freshSession(event, deps);

        const resumed = await tryResume(state, deps);
        if (resumed) {
          return { next: resumed.state, result: { context: renderResume(resumed.thread, deps.now()), notice: resumeNotice(resumed.thread) } };
        }

        if (!state.threadId && !state.pendingThread) {
          const title = titleFromText(event.prompt);
          const prompt = event.prompt.trim();
          const pendingThread = {
            title,
            ...(prompt !== title && { prompt: prompt.length > MAX_PROMPT_NOTE ? `${prompt.slice(0, MAX_PROMPT_NOTE - 1)}…` : prompt }),
            branch: await deps.currentBranch(),
            createdAt: deps.now().toISOString(),
          };
          state = { ...state, pendingThread, updatedAt: deps.now().toISOString() };
        }

        const { threads } = await deps.store.list();
        const own = threads.find((t) => t.id === state.threadId);
        const selected = rankThreads(threads, {
          me: deps.identity,
          branch: await deps.currentBranch(),
          text: event.prompt,
          files: [...(own?.files ?? []), ...state.pendingFiles],
          excludeThreadIds: ownThreadIds(state),
          now: deps.now(),
        })
          .filter((r) => r.score >= PROMPT_MIN_SCORE && state.surfaced[r.thread.id] !== r.thread.updatedAt)
          .slice(0, PROMPT_LIMIT);
        return {
          next: markSurfaced(state, selected),
          result: { context: renderContext('Related work by your team:', selected, deps.now()), notice: summarize(selected, deps.now()) },
        };
      });

    case 'tool-before': {
      const { edited: files } = await toolFiles(event, deps);
      if (files.length === 0) return {};
      return deps.sessions.update<HookResult>(event.sessionId, async (cur) => {
        let state = cur ?? freshSession(event, deps);
        const unwarned = files.filter((f) => !state.warnedFiles.includes(f));
        const firstTouch = files.filter((f) => !state.touchedFiles.includes(f));
        if (unwarned.length === 0 && firstTouch.length === 0) return { next: state, result: {} };

        const [{ threads }, claimSets] = await Promise.all([deps.store.list(), deps.store.listClaims()]);
        const now = deps.now();
        const parts: string[] = [];
        let notice: string | undefined;

        // 1. Overlap: someone else's claim or open thread on the file.
        const warned: string[] = [];
        const warnedThreadIds = new Set<string>();
        for (const { file, claims, threads: overlaps } of overlapsFor(unwarned, threads, claimSets, {
          me: deps.identity,
          excludeThreadIds: ownThreadIds(state),
          now,
        })) {
          warned.push(file);
          overlaps.forEach((t) => warnedThreadIds.add(t.id));
          if (claims.length) parts.push(renderClaimWarning(file, claims, now));
          if (overlaps.length) parts.push(renderOverlapWarning(file, overlaps, now));
          notice ??= overlapNotice(file, claims, overlaps, now);
        }
        if (warned.length > 1) notice += ` and ${warned.length - 1} more file(s)`;

        // 2. History: earlier threads on files touched for the first time this session.
        const history = await historyFor(firstTouch, threads, state, deps, warnedThreadIds);
        if (history.text) parts.push(history.text);

        state = markSurfaced(
          { ...state, warnedFiles: [...state.warnedFiles, ...warned], touchedFiles: [...state.touchedFiles, ...firstTouch] },
          history.shown,
        );
        return { next: state, result: { context: parts.join('\n\n') || undefined, notice: notice ?? summarize(history.shown, now) } };
      });
    }

    case 'tool-used': {
      const { edited, touched, root } = await toolFiles(event, deps);
      if (touched.length === 0) return {};
      return deps.sessions.update<HookResult>(event.sessionId, async (cur) => {
        let state = cur ?? freshSession(event, deps);
        if (root && edited.length && !state.editRoots.includes(root)) state = { ...state, editRoots: [...state.editRoots, root] };
        if (edited.length) state = { ...state, ...recordProgress(state), pendingFiles: [...new Set([...state.pendingFiles, ...edited])], updatedAt: deps.now().toISOString() };

        // Reads: show the file's history on first touch (edits already got it before the edit).
        const firstTouch = touched.filter((f) => !state.touchedFiles.includes(f));
        if (firstTouch.length === 0) return { next: state, result: {} };
        const { threads } = await deps.store.list();
        const history = await historyFor(firstTouch, threads, state, deps);
        state = markSurfaced({ ...state, touchedFiles: [...state.touchedFiles, ...firstTouch] }, history.shown);
        return { next: state, result: { context: history.text || undefined, notice: summarize(history.shown, deps.now()) } };
      });
    }

    case 'tool-failed': {
      // A call the user rejected or stopped is not the agent failing.
      if (isUserStop(event.error, event.interrupted)) return {};
      return deps.sessions.update<HookResult>(event.sessionId, async (cur) => {
        const state = cur ?? freshSession(event, deps);
        const step = recordFailure(
          state,
          { toolName: event.toolName, toolInput: event.toolInput, error: event.error, at: deps.now().toISOString() },
          (text) => clean(text, deps),
        );
        const notice = step.becameStuck
          ? `sticky-note: marked this thread stuck: "${step.becameStuck.description}" failed ${STUCK_REPEAT_THRESHOLD} times in a row`
          : undefined;
        return { next: { ...state, ...step.state, updatedAt: deps.now().toISOString() }, result: { notice } };
      });
    }

    case 'turn-end':
      await deps.sessions.update(event.sessionId, async (cur) => {
        if (!cur) return { next: null, result: undefined };
        let state = await flush(await noteChangedFiles(cur, deps), deps);
        const sinceSync = state.lastSyncAt ? deps.now().getTime() - Date.parse(state.lastSyncAt) : Infinity;
        // Publish a brand-new thread right away so teammates see the session; otherwise throttle.
        const justCreated = !cur.threadId && state.threadId !== null;
        const syncDue = justCreated || sinceSync >= BACKGROUND_SYNC_INTERVAL_MS;

        // Heartbeat (presence) and commit attribution, written when we're about to sync or there are new commits.
        if (state.threadId) {
          const thread = await deps.store.get(state.threadId);
          if (thread) {
            const commits = state.baseHead ? (await deps.myCommitsSince(state.baseHead)).filter((c) => !thread.commits.includes(c)) : [];
            // A thread created this turn already carries a fresh heartbeat.
            if ((syncDue && !justCreated) || commits.length) {
              let beat = heartbeat(thread, state.sessionId, { commits, now: deps.now() });
              // Files a commit changed count too, even if they never showed as changed between turns.
              if (commits.length) beat = recordActivity(beat, { files: await deps.commitFiles(commits), person: deps.identity, now: deps.now() });
              if (beat !== thread) await deps.store.save(beat, `thread ${thread.id}: ${commits.length ? `${commits.length} commit(s)` : 'heartbeat'}`);
            }
          }
        }
        if (!state.baseHead) state = { ...state, baseHead: await deps.head() };
        if (syncDue) {
          deps.syncInBackground();
          state = { ...state, lastSyncAt: deps.now().toISOString() };
        }
        return { next: state, result: undefined };
      });
      return {};

    case 'session-end': {
      await deps.sessions.update(event.sessionId, async (cur) => {
        if (!cur) return { next: null, result: undefined };
        const state = await flush(cur, deps);
        const thread = state.threadId ? await deps.store.get(state.threadId) : null;
        if (thread) {
          await captureTranscript(thread, state.sessionId, event.transcriptPath, deps);
          const ended = endSession(thread, state.sessionId, deps.now());
          if (ended !== thread) await deps.store.save(ended, `thread ${thread.id}: session ended`);
        }
        return { next: null, result: undefined };
      });
      const result = await deps.store.sync();
      await deps.log(result.skipped ? `sync skipped: ${result.skipped}` : `synced: pulled ${result.pulled}, pushed ${result.pushed}${result.merged ? `, merged ${result.merged} thread(s)` : ''}`);
      if (result.discarded.length) {
        const notice = `sticky-note: a teammate's gc expired ${result.discarded.length} thread(s) you had unsynced changes to, so those changes were dropped (${result.discarded.join(', ')}). Run "sticky-note show <id>" to see what remains.`;
        return { notice };
      }
      return {};
    }
  }
}

/**
 * Repo files a tool call edited and touched. Asks git for the repo's other worktrees only when
 * the path is outside this one, so the usual edit costs no extra git call.
 */
async function toolFiles(
  event: { toolName: string; toolInput: Record<string, unknown>; cwd: string },
  deps: HookDeps,
): Promise<{ edited: string[]; touched: string[]; root?: string }> {
  const pick = (roots: string[]) => ({
    edited: editedFiles(event.toolName, event.toolInput, event.cwd, roots),
    touched: touchedFiles(event.toolName, event.toolInput, event.cwd, roots),
  });
  const here = pick([deps.repoRoot]);
  if (here.touched.length) return here;
  for (const root of await deps.otherWorktrees()) {
    const there = pick([root]);
    if (there.touched.length) return { ...there, root };
  }
  return here;
}

/**
 * Credit files that became changed since the last check (by any tool, including shell commands) to the
 * session, by comparing git status in its own checkout and the worktrees it edited in. A checkout seen for
 * the first time only sets the baseline. Two sessions sharing one checkout may both be credited.
 */
async function noteChangedFiles(state: SessionState, deps: HookDeps): Promise<SessionState> {
  const dirty = { ...state.dirty };
  const found: string[] = [];
  for (const root of [deps.repoRoot, ...state.editRoots]) {
    const now = await deps.changedFiles(root);
    // Skip a checkout git can't read, or one so full of changes (e.g. unignored build output) it would bloat the session file.
    if (now === null || now.length > MAX_TRACKED_CHANGES) continue;
    const before = dirty[root];
    if (before) found.push(...now.filter((f) => !before.includes(f)));
    dirty[root] = now;
  }
  return { ...state, dirty, pendingFiles: [...new Set([...state.pendingFiles, ...found])] };
}

/** Commit the session's planned thread and pending files; returns the updated session state. */
async function flush(state: SessionState, deps: HookDeps): Promise<SessionState> {
  const now = deps.now();

  if (!state.threadId && state.pendingThread) {
    const thread = createThread({
      title: clean(state.pendingThread.title, deps),
      author: deps.identity,
      branch: state.pendingThread.branch,
      files: state.pendingFiles,
      // Keeps the whole request searchable and visible to teammates when the title shortened it.
      narrative: state.pendingThread.prompt ? `Asked: ${clean(state.pendingThread.prompt, deps)}` : undefined,
      session: { id: state.sessionId, agent: state.agent, startedAt: state.startedAt, lastActiveAt: now.toISOString() },
      now: new Date(state.pendingThread.createdAt),
    });
    const outcome = applyOutcome(thread, state, deps);
    await deps.store.save(outcome.thread, `thread ${thread.id}: started in ${state.agent}`);
    await deps.store.appendAudit(deps.identity, { action: 'thread.created', threadId: thread.id, detail: thread.title });
    return {
      ...state,
      threadId: thread.id,
      pendingThread: null,
      pendingFiles: [],
      pendingFailures: [],
      pendingStatus: null,
      stuckMarked: outcome.stuckMarked,
      updatedAt: now.toISOString(),
    };
  }

  const hasOutcome = state.pendingFailures.length > 0 || state.pendingStatus !== null;
  if (!state.threadId || (state.pendingFiles.length === 0 && !hasOutcome)) return state;
  const thread = await deps.store.get(state.threadId);
  let stuckMarked = state.stuckMarked;
  if (thread) {
    const withFiles = recordActivity(thread, { files: state.pendingFiles, person: deps.identity, now });
    const outcome = applyOutcome(withFiles, state, deps);
    stuckMarked = outcome.stuckMarked;
    if (outcome.thread !== thread) {
      const parts = [
        state.pendingFiles.length && `${state.pendingFiles.length} file(s) touched`,
        state.pendingFailures.length && `${state.pendingFailures.length} failed approach(es)`,
        outcome.thread.status !== thread.status && `status ${outcome.thread.status}`,
      ].filter(Boolean);
      await deps.store.save(outcome.thread, `thread ${thread.id}: ${parts.join(', ')}`);
    }
  }
  return { ...state, pendingFiles: [], pendingFailures: [], pendingStatus: null, stuckMarked, updatedAt: now.toISOString() };
}

/** Write a session's failed approaches and stuck/active decision onto its thread. */
function applyOutcome(thread: Thread, state: SessionState, deps: HookDeps): { thread: Thread; stuckMarked: boolean } {
  const toStuck = state.pendingStatus === 'stuck' && thread.status === 'active';
  const toActive = state.pendingStatus === 'active' && thread.status === 'stuck';
  const updated = addNotes(
    thread,
    {
      failedApproaches: state.pendingFailures,
      ...(toStuck && { status: 'stuck' as const }),
      ...(toActive && { status: 'active' as const }),
    },
    { person: deps.identity, now: deps.now() },
  );
  // Only a stuck this session set is ours to clear; one a teammate set stays until they or a resume change it.
  return { thread: updated, stuckMarked: toStuck ? true : state.pendingStatus === 'active' ? false : state.stuckMarked };
}

/** Save a session's transcript on its thread, redacted if configured. Skipped when capture is off or the file is unreadable. */
async function captureTranscript(thread: Thread, sessionId: string, transcriptPath: string | undefined, deps: HookDeps): Promise<void> {
  if (!deps.config.captureTranscripts || !transcriptPath || thread.status === 'expired') return;
  const raw = await deps.readFile(transcriptPath);
  if (raw === null) return;
  // A bad id or a failed write must not stop the session from ending and syncing.
  try {
    await deps.store.saveTranscript(thread.id, sessionId, clean(raw, deps), `transcript ${thread.id}: session ${sessionId}`);
  } catch (err) {
    await deps.log(`transcript not saved: ${(err as Error).message}`);
  }
}

/** Scrub secrets from text that gets stored as a note, when redaction is on. */
function clean(text: string, deps: HookDeps): string {
  return deps.config.redactTranscripts ? redactSecrets(text) : text;
}

/** Team conventions as a context block, or '' when none are configured. */
function conventionsBlock(conventions: string[]): string {
  if (conventions.length === 0) return '';
  return ['[sticky-note] Team conventions:', ...conventions.map((c) => `- ${c}`)].join('\n');
}

/** Cut injected context to the token budget (about 4 characters per token), at a line boundary. */
export function capToBudget(text: string, budgetTokens: number): string {
  const max = budgetTokens * 4;
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const end = cut.lastIndexOf('\n') > 0 ? cut.lastIndexOf('\n') : max;
  return `${text.slice(0, end)}\n[sticky-note] …more omitted to fit the token budget; use \`sticky-note show <id>\` for details.`;
}

/** Earlier threads on files touched for the first time this session, not yet shown. */
async function historyFor(
  files: string[],
  threads: Thread[],
  state: SessionState,
  deps: HookDeps,
  skip: Set<string> = new Set(),
): Promise<{ text: string; shown: RankedThread[] }> {
  if (files.length === 0) return { text: '', shown: [] };
  const own = new Set(ownThreadIds(state));
  const shown: RankedThread[] = [];
  for (const file of files) {
    const found = fileHistory(threads, file, await deps.fileCommits(file), {
      exclude: (t) =>
        own.has(t.id) || skip.has(t.id) || state.surfaced[t.id] === t.updatedAt || shown.some((r) => r.thread.id === t.id),
    });
    shown.push(...found);
  }
  shown.sort((a, b) => b.thread.updatedAt.localeCompare(a.thread.updatedAt));
  const top = shown.slice(0, HISTORY_LIMIT);
  const heading = files.length === 1 ? `Earlier work on ${files[0]}:` : `Earlier work on ${files.join(', ')}:`;
  return { text: renderContext(heading, top, deps.now()), shown: top };
}

function overlapNotice(file: string, claims: ActiveClaim[], overlaps: Thread[], now: Date): string {
  const claim = claims[0];
  if (claim) return `sticky-note: ${claim.owner.name} has claimed ${file}${claim.reason ? ` (${claim.reason})` : ''}`;
  const lead = overlaps[0]!;
  const who = lead.contributors.at(-1)?.name ?? lead.author.name;
  return `sticky-note: ${who} ${isLive(lead, now) ? 'is working on' : 'has open work on'} ${file} ("${lead.title}")`;
}

/**
 * If `sticky-note resume` armed a thread for this repo, attach the session to
 * it: end whatever it was tracking before (without losing that work — it
 * stays as its own thread), add a session ref to the resumed thread, and
 * audit the resume. Returns null if there was nothing to resume.
 */
async function tryResume(state: SessionState, deps: HookDeps): Promise<{ state: SessionState; thread: Thread } | null> {
  const resumeId = await deps.consumeResumeIntent();
  if (!resumeId) return null;
  const thread = await deps.store.get(resumeId).catch(() => null);
  // Thread no longer exists or has expired; the intent is already consumed, so just carry on normally.
  if (!thread || thread.status === 'expired') return null;
  if (state.threadId === thread.id) return null; // already resumed this one; nothing to do

  if (state.threadId) {
    const old = await deps.store.get(state.threadId).catch(() => null);
    if (old) {
      const ended = endSession(old, state.sessionId, deps.now());
      if (ended !== old) await deps.store.save(ended, `thread ${old.id}: session ended (resumed another thread)`);
    }
  }

  const resumed = resumeThread(thread, { id: state.sessionId, agent: state.agent, startedAt: state.startedAt }, deps.now());
  await deps.store.save(resumed, `thread ${resumed.id}: resumed`);
  await deps.store.appendAudit(deps.identity, { action: 'thread.resumed', threadId: resumed.id, detail: resumed.title });

  return {
    // Failure streaks and stuck decisions belonged to the previous thread.
    state: {
      ...state,
      threadId: resumed.id,
      pendingThread: null,
      failureCounts: {},
      pendingStatus: null,
      stuckMarked: false,
      updatedAt: deps.now().toISOString(),
    },
    thread: resumed,
  };
}

function resumeNotice(t: Thread): string {
  return `sticky-note: Resumed "${t.title}" (${t.id}) — continuing from here.`;
}

function ownThreadIds(state: SessionState): string[] {
  return state.threadId ? [state.threadId] : [];
}

function markSurfaced(state: SessionState, shown: RankedThread[]): SessionState {
  if (shown.length === 0) return state;
  const surfaced = { ...state.surfaced };
  for (const { thread } of shown) surfaced[thread.id] = thread.updatedAt;
  return { ...state, surfaced };
}

/** One line for the person, e.g. `sticky-note: 3 related threads (1 stuck, 1 in progress) — "Fix login" by Alice, …` */
function summarize(shown: RankedThread[], now: Date): string | undefined {
  if (shown.length === 0) return undefined;
  const stuck = shown.filter((r) => r.thread.status === 'stuck').length;
  const live = shown.filter((r) => isLive(r.thread, now)).length;
  const tags = [stuck && `${stuck} stuck`, live && `${live} in progress`].filter(Boolean).join(', ');
  const names = shown.slice(0, 2).map((r) => `"${r.thread.title}" by ${r.thread.author.name}`).join(', ');
  const noun = shown.length === 1 ? 'thread' : 'threads';
  return `sticky-note: ${shown.length} related ${noun}${tags ? ` (${tags})` : ''} — ${names}${shown.length > 2 ? ', …' : ''}`;
}

function freshSession(event: HookEvent, deps: HookDeps): SessionState {
  const iso = deps.now().toISOString();
  return SessionState.parse({ sessionId: event.sessionId, agent: event.agent, startedAt: iso, updatedAt: iso });
}
