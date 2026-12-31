import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Git } from '../../src/core/git.js';
import { GitBranchStore } from '../../src/core/store/git-branch-store.js';
import { createThread, type Thread } from '../../src/core/thread.js';
import { runCli } from '../helpers/cli.js';
import { cleanupTmpDirs, makeBareRemote, makeRepo, tmpDir } from '../helpers/repo.js';

afterEach(cleanupTmpDirs);

const BRANCH = 'sticky-note/context';
const alice = { name: 'Alice', email: 'alice@example.com' };
const bob = { name: 'Bob', email: 'bob@example.com' };
const DAY = 86_400_000;

async function setup() {
  const { dir, git } = await makeRepo();
  expect((await runCli(['init', '--skip-hooks', '--skip-mcp'], { cwd: dir })).code).toBe(0);
  const store = new GitBranchStore({ repoDir: dir, dataBranch: BRANCH, remote: 'origin' });
  return { dir, git, store };
}

function thread(title: string, overrides: Partial<Thread> = {}, now = new Date()): Thread {
  return { ...createThread({ title, author: alice, branch: 'main', now }), ...overrides };
}

const TRANSCRIPT = [
  JSON.stringify({ type: 'user', message: { role: 'user', content: 'Fix the login redirect' } }),
  JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'On it.' }] } }),
].join('\n');

describe('transcript command', () => {
  it('shows, lists and dumps a thread transcript', async () => {
    const { dir, store } = await setup();
    const t = thread('Fix login');
    await store.save(t);
    await store.saveTranscript(t.id, 'sess-1', TRANSCRIPT);

    const readable = await runCli(['transcript', t.id], { cwd: dir });
    expect(readable.out).toContain('user: Fix the login redirect');
    expect(readable.out).toContain('agent: On it.');

    const list = await runCli(['transcript', t.id, '--list', '--json'], { cwd: dir });
    expect(list.json().sessions).toEqual([{ sessionId: 'sess-1', lines: 2 }]);

    expect((await runCli(['transcript', t.id, '--raw'], { cwd: dir })).out).toContain('"type":"user"');
  });

  it('says so when a thread has no transcript', async () => {
    const { dir, store } = await setup();
    const t = thread('Nothing captured');
    await store.save(t);
    expect((await runCli(['transcript', t.id], { cwd: dir })).out).toMatch(/No transcript captured/);
  });
});

describe('blame command', () => {
  it('maps each line to the thread whose session made its commit', async () => {
    const { dir, git, store } = await setup();
    await writeFile(path.join(dir, 'app.ts'), 'const a = 1;\nconst b = 2;\n');
    await git.run(['add', 'app.ts']);
    await git.run(['commit', '--quiet', '-m', 'add app']);
    const sha = await git.run(['rev-parse', 'HEAD']);
    const t = thread('Scaffold app', { commits: [sha] });
    await store.save(t);

    const res = await runCli(['blame', 'app.ts', '--json'], { cwd: dir });
    expect(res.code).toBe(0);
    expect(res.json().ranges).toEqual([
      expect.objectContaining({ start: 1, end: 2, commit: sha, thread: expect.objectContaining({ id: t.id, title: 'Scaffold app' }) }),
    ]);

    const one = await runCli(['blame', 'app.ts', '--lines', '2', '--json'], { cwd: dir });
    expect(one.json().ranges).toHaveLength(1);
  });

  it('rejects a bad line range', async () => {
    const { dir } = await setup();
    expect((await runCli(['blame', 'app.ts', '--lines', '9-3'], { cwd: dir })).code).toBe(2);
  });
});

describe('gc command', () => {
  it('marks idle open threads stale and expires old closed ones, with a dry run first', async () => {
    const { dir, store } = await setup();
    const old = new Date(Date.now() - 30 * DAY);
    const idle = thread('Idle work', { files: ['src/a.ts'] }, old);
    const empty = thread('Just a question', {}, old);
    const closedOld = { ...thread('Finished long ago', {}, old), status: 'closed' as const, closedAt: old.toISOString() };
    await store.save(idle);
    await store.save(empty);
    await store.save(closedOld);
    await store.saveTranscript(closedOld.id, 'sess-x', TRANSCRIPT);

    const dry = await runCli(['gc', '--dry-run', '--json'], { cwd: dir });
    expect(dry.json()).toMatchObject({ dryRun: true, stale: [idle.id], closed: [empty.id], expired: [closedOld.id] });
    expect((await store.get(idle.id))!.status).toBe('active');

    await runCli(['gc'], { cwd: dir });
    expect((await store.get(idle.id))!.status).toBe('stale');
    expect((await store.get(empty.id))!.status).toBe('closed');
    expect(await store.get(closedOld.id)).toMatchObject({ status: 'expired', title: '(expired)' });
    expect(await store.listTranscripts(closedOld.id)).toEqual([]);
  });
});

describe('sync applies retention', () => {
  it('marks idle threads stale and closes empty ones, but never expires anything', async () => {
    const { dir, store } = await setup();
    const old = new Date(Date.now() - 30 * DAY);
    const idle = thread('Idle work', { files: ['src/a.ts'] }, old);
    const empty = thread('Just a question', {}, old);
    const closedOld = { ...thread('Finished long ago', {}, old), status: 'closed' as const, closedAt: old.toISOString() };
    for (const t of [idle, empty, closedOld]) await store.save(t);

    await runCli(['sync'], { cwd: dir });
    expect((await store.get(idle.id))!.status).toBe('stale');
    expect((await store.get(empty.id))!.status).toBe('closed');
    expect((await store.get(closedOld.id))!.status).toBe('closed'); // expiry stays in gc
  });
});

describe('reset command', () => {
  it('refuses without --force, and with --force deletes threads and transcripts', async () => {
    const { dir, store } = await setup();
    const t = thread('Doomed');
    await store.save(t);
    await store.saveTranscript(t.id, 'sess-1', TRANSCRIPT);
    await store.appendAudit(alice, { action: 'thread.created', threadId: t.id, detail: t.title });

    expect((await runCli(['reset'], { cwd: dir })).code).toBe(2);
    expect((await store.list()).threads).toHaveLength(1);

    expect((await runCli(['reset', '--force', '--keep-audit'], { cwd: dir })).code).toBe(0);
    expect((await store.list()).threads).toHaveLength(0);
    expect(await store.listTranscripts()).toEqual([]);
    expect((await store.listAudit()).flatMap((l) => l.entries)).toHaveLength(1);

    await runCli(['reset', '--force'], { cwd: dir });
    expect(await store.listAudit()).toEqual([]);
  });
});

describe('overlap command', () => {
  it('reports a teammate’s open thread on a file', async () => {
    const { dir, store } = await setup();
    await store.save(thread('Bob on auth', { author: bob, contributors: [bob], files: ['src/auth.ts'] }));

    const hit = await runCli(['overlap', 'src/auth.ts', '--json'], { cwd: dir });
    expect(hit.json().overlaps).toEqual([expect.objectContaining({ file: 'src/auth.ts' })]);
    expect(hit.out).toContain('Bob');

    const miss = await runCli(['overlap', 'src/other.ts'], { cwd: dir });
    expect(miss.out).toMatch(/No overlaps/);
  });
});

describe('audit filters', () => {
  it('filters by file and since, and rejects a bad date', async () => {
    const { dir, store } = await setup();
    await store.appendAudit(alice, { action: 'claim.created', file: 'src/auth.ts' });
    await store.appendAudit(alice, { action: 'claim.created', file: 'src/db.ts' });

    const byFile = await runCli(['audit', '--file', 'src/auth.ts', '--json'], { cwd: dir });
    expect(byFile.json().entries.map((e: { file: string }) => e.file)).toEqual(['src/auth.ts']);

    expect((await runCli(['audit', '--since', '2000-01-01', '--json'], { cwd: dir })).json().total).toBe(2);
    expect((await runCli(['audit', '--since', 'not-a-date'], { cwd: dir })).code).toBe(2);
  });
});

describe('transcripts captured through the hook path', () => {
  it('saves the session transcript at session end, with secrets redacted', async () => {
    const { dir, store } = await setup();
    const transcriptPath = path.join(await tmpDir('sticky-note-transcript-'), 'session.jsonl');
    await writeFile(
      transcriptPath,
      [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'Set up the API client' } }),
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'use token: abc123secret' } }),
      ].join('\n'),
    );
    const base = { session_id: 'sess-hook', cwd: dir, transcript_path: transcriptPath };
    const hook = (payload: object) => runCli(['run-hook', 'claude-code'], { cwd: dir, stdin: JSON.stringify({ ...base, ...payload }) });

    await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'Set up the API client' });
    await hook({ hook_event_name: 'Stop' });
    await hook({ hook_event_name: 'SessionEnd', reason: 'other' });

    const [only] = (await store.list()).threads;
    expect(only).toBeDefined();
    const refs = await store.listTranscripts(only!.id);
    expect(refs).toEqual([{ threadId: only!.id, sessionId: 'sess-hook' }]);
    const saved = await store.readTranscript(refs[0]!);
    expect(saved).toContain('Set up the API client');
    expect(saved).not.toContain('abc123secret');
    expect(saved).toContain('[REDACTED]');
  });
});

describe('stuck detection through the hook path', () => {
  const failure = {
    hook_event_name: 'PostToolUseFailure',
    tool_name: 'Bash',
    tool_input: { command: 'npm test -- parser' },
    error: 'Exit code 1\nFAIL parser.test.ts',
  };

  async function hookFor(dir: string, sessionId: string) {
    return (payload: object) =>
      runCli(['run-hook', 'claude-code'], {
        cwd: dir,
        stdin: JSON.stringify({ session_id: sessionId, cwd: dir, transcript_path: '/dev/null', ...payload }),
      });
  }

  it('marks the thread stuck after the same command fails three times, and records the failed approach', async () => {
    const { dir, store } = await setup();
    const hook = await hookFor(dir, 'sess-stuck');

    await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'Make the parser tests pass' });
    await hook(failure);
    await hook(failure);
    expect((await hook(failure)).out).toContain('marked this thread stuck');
    await hook({ hook_event_name: 'Stop' });

    const [only] = (await store.list()).threads;
    expect(only).toMatchObject({
      title: 'Make the parser tests pass',
      status: 'stuck',
      failedApproaches: [{ description: 'Bash: npm test -- parser', reason: 'Exit code 1 FAIL parser.test.ts' }],
    });

    // New work from the session clears the stuck status it set.
    await hook({ hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: 'src/parser.ts' } });
    await hook({ hook_event_name: 'Stop' });
    expect((await store.get(only!.id))?.status).toBe('active');
  });

  it('does not mark stuck on a single failure', async () => {
    const { dir, store } = await setup();
    const hook = await hookFor(dir, 'sess-once');

    await hook({ hook_event_name: 'UserPromptSubmit', prompt: 'Fix the flaky parser test' });
    await hook(failure);
    await hook({ hook_event_name: 'Stop' });

    const [only] = (await store.list()).threads;
    expect(only).toMatchObject({ status: 'active', failedApproaches: [{ description: 'Bash: npm test -- parser' }] });
  });
});

describe('migrate-v3 command', () => {
  /** Create a branch with the given files (paths may be nested) using plumbing, so no checkout is needed. */
  async function makeBranch(git: Git, branch: string, files: Record<string, string>): Promise<void> {
    const scratch = await tmpDir('sticky-note-index-');
    const env = { GIT_INDEX_FILE: path.join(scratch, 'index') };
    for (const [file, content] of Object.entries(files)) {
      const source = path.join(scratch, 'blob');
      await writeFile(source, content);
      const sha = await git.run(['hash-object', '-w', source]);
      await git.run(['update-index', '--add', '--cacheinfo', `100644,${sha},${file}`], { env });
    }
    const tree = await git.run(['write-tree'], { env });
    const commit = await git.run(['commit-tree', tree, '-m', 'v3 data']);
    await git.run(['update-ref', `refs/heads/${branch}`, commit]);
  }

  it('imports v3 threads and transcripts, skips what is already here, and supports --dry-run', async () => {
    const { dir, git, store } = await setup();
    const v3 = {
      version: '2',
      threads: [
        { id: 'v3-thread-1', status: 'closed', user: 'dbandaru', created_at: '2026-04-09T10:00:00.000Z', closed_at: '2026-04-10T10:00:00.000Z', related_session_ids: ['v3-sess-1'], narrative: 'Old work', files_touched: ['a.ts'] },
        { id: 'v3-thread-2', status: 'expired', user: 'dbandaru', closed_at: '2026-04-13T21:25:13.814Z' },
      ],
    };
    const transcript = JSON.stringify({ session_id: 'v3-sess-1', redacted: true, transcript: TRANSCRIPT });
    await makeBranch(git, 'sticky-note/data', { 'sticky-note.json': JSON.stringify(v3), 'transcripts/v3-sess-1.jsonl': transcript });

    const dry = await runCli(['migrate-v3', '--dry-run', '--json'], { cwd: dir });
    expect(dry.json()).toMatchObject({ dryRun: true, threadsFound: 2, threadsImported: 2, transcriptsImported: 1 });
    expect((await store.list()).threads).toHaveLength(0);

    expect((await runCli(['migrate-v3'], { cwd: dir })).code).toBe(0);
    const threads = (await store.list({ status: ['closed', 'expired'] })).threads;
    expect(threads.map((t) => t.id).sort()).toEqual(['v3-thread-1', 'v3-thread-2']);
    expect(await store.listTranscripts('v3-thread-1')).toEqual([{ threadId: 'v3-thread-1', sessionId: 'v3-sess-1' }]);

    const again = await runCli(['migrate-v3', '--json'], { cwd: dir });
    expect(again.json()).toMatchObject({ threadsImported: 0, threadsAlreadyHere: 2 });
  });

  it('fails clearly when the v3 branch is missing', async () => {
    const { dir } = await setup();
    const res = await runCli(['migrate-v3'], { cwd: dir });
    expect(res.code).toBe(1);
    expect(res.err).toMatch(/No v3 data found/);
  });

describe('hardening', () => {
  it('refuses a thread id that would escape the data branch', async () => {
    const { store } = await setup();
    await expect(store.save({ ...thread('Escape'), id: '../../escape' })).rejects.toThrow(/Invalid thread id/);
  });

  it('refuses to close an expired thread', async () => {
    const { dir, store } = await setup();
    const tomb = { ...thread('Gone'), status: 'expired' as const, title: '(expired)' };
    await store.save(tomb);
    const res = await runCli(['close', tomb.id], { cwd: dir });
    expect(res.code).toBe(1);
    expect((await store.get(tomb.id))!.status).toBe('expired');
  });

  it('lists stale threads with the default thread view', async () => {
    const { dir, store } = await setup();
    await store.save({ ...thread('Quiet work'), status: 'stale' as const });
    expect((await runCli(['threads', '--json'], { cwd: dir })).json().threads.map((t: Thread) => t.title)).toContain('Quiet work');
  });

  it('does not bring back transcripts for expired v3 threads', async () => {
    const { dir, git, store } = await setup();
    const v3 = {
      threads: [{ id: 'v3-expired', status: 'expired', user: 'dbandaru', closed_at: '2026-04-13T21:25:13.814Z', related_session_ids: ['v3-sess-dead'] }],
    };
    const indexFile = path.join(await tmpDir('sticky-note-index-'), 'index');
    const env = { GIT_INDEX_FILE: indexFile };
    const blob = async (content: string) => {
      const src = path.join(path.dirname(indexFile), `blob-${Math.random()}`);
      await writeFile(src, content);
      return git.run(['hash-object', '-w', src]);
    };
    await git.run(['update-index', '--add', '--cacheinfo', `100644,${await blob(JSON.stringify(v3))},sticky-note.json`], { env });
    await git.run(['update-index', '--add', '--cacheinfo', `100644,${await blob(JSON.stringify({ session_id: 'v3-sess-dead', redacted: true, transcript: TRANSCRIPT }))},transcripts/v3-sess-dead.jsonl`], { env });
    await git.run(['update-ref', 'refs/heads/sticky-note/data', await git.run(['commit-tree', await git.run(['write-tree'], { env }), '-m', 'v3'])]);

    expect((await runCli(['migrate-v3'], { cwd: dir })).code).toBe(0);
    expect(await store.listTranscripts('v3-expired')).toEqual([]);
  });
});

  it('reports threads whose unsynced changes were dropped by a teammate\'s expiry', async () => {
    const remote = await makeBareRemote();
    const a = await makeRepo({ remote, user: 'Alice' });
    expect((await runCli(['init', '--skip-hooks', '--skip-mcp'], { cwd: a.dir })).code).toBe(0);
    const storeA = new GitBranchStore({ repoDir: a.dir, dataBranch: BRANCH, remote: 'origin' });
    const shared = thread('Shared work');
    await storeA.save(shared);
    await storeA.sync();

    const b = await makeRepo({ remote, user: 'Bob' });
    expect((await runCli(['init', '--skip-hooks', '--skip-mcp'], { cwd: b.dir })).code).toBe(0);
    const storeB = new GitBranchStore({ repoDir: b.dir, dataBranch: BRANCH, remote: 'origin' });
    await storeB.sync();
    // Bob edits the thread without syncing yet.
    await storeB.save({ ...(await storeB.get(shared.id))!, files: ['src/bob.ts'] });

    // Alice's gc expires it and she syncs first.
    await storeA.save({ ...(await storeA.get(shared.id))!, status: 'expired', title: '(expired)', files: [], narrative: '' });
    await storeA.sync();

    const res = await storeB.sync();
    expect(res.discarded).toEqual([shared.id]);
    expect((await storeB.get(shared.id))!.status).toBe('expired');
  });
});
