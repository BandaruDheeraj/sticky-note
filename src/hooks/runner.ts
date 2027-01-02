import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Services } from '../cli/context.js';
import { syncInBackground } from '../core/background-sync.js';
import type { AgentAdapter, HookEvent } from './events.js';
import { handleHookEvent } from './handlers.js';

/**
 * Entry point for every hook invocation. Never throws and never fails the
 * agent: errors are written to .git/sticky-note/logs/hooks.log instead.
 * Returns what to print on stdout.
 */
export async function runHook(adapter: AgentAdapter, rawInput: string, eventHint?: string): Promise<string> {
  // A credential prompt would hang the agent; fail fast instead.
  process.env.GIT_TERMINAL_PROMPT = '0';

  let event: HookEvent | null = null;
  let services: Services | undefined;
  const started = Date.now();
  try {
    // Some agents don't put the event name in the payload; the installed command passes it instead.
    const payload = JSON.parse(rawInput) as Record<string, unknown>;
    if (eventHint && typeof payload === 'object' && payload !== null && payload.hook_event_name === undefined) {
      payload.hook_event_name = eventHint;
    }
    event = adapter.parse(payload);
    if (!event) return '';

    services = new Services(event.cwd);
    if (!(await services.git().isRepo())) return '';
    if (!(await services.config()).exists) return ''; // repo hasn't opted in via `init`

    const log = await services.log();
    // A "start" with no matching "ok"/"FAILED" means the agent killed the hook (e.g. timeout).
    await log.write(`${adapter.name} ${event.kind} session=${event.sessionId} start`);
    const [store, sessions, identity, repoRoot, resumeIntent, { config }] = await Promise.all([
      services.store(),
      services.sessions(),
      services.identity(),
      services.repoRoot(),
      services.resumeIntent(),
      services.config(),
    ]);
    const result = await handleHookEvent(event, {
      store,
      sessions,
      identity,
      repoRoot,
      otherWorktrees: async () => {
        const out = await services!.git().tryRun(['worktree', 'list', '--porcelain']);
        // sticky-note's own data worktree lives inside .git; it isn't code.
        const gitDir = path.resolve(await services!.git().commonDir());
        return (out ?? '')
          .split('\n')
          .filter((line) => line.startsWith('worktree '))
          .map((line) => path.resolve(line.slice('worktree '.length)))
          .filter((root) => root !== path.resolve(repoRoot) && !root.startsWith(gitDir + path.sep));
      },
      changedFiles: async (root) => {
        const out = await services!.git().at(root).tryRun(['status', '--porcelain', '-z', '--untracked-files=all']);
        return out === null ? null : parseStatusZ(out);
      },
      commitFiles: async (commits) => {
        const out = await services!.git().tryRun(['show', '--name-only', '--format=', ...commits]);
        return [...new Set((out ?? '').split('\n').filter(Boolean))];
      },
      currentBranch: () => services!.git().currentBranch(),
      syncInBackground: () => syncInBackground(repoRoot, log.file),
      consumeResumeIntent: () => resumeIntent.consume(),
      head: async () => (await services!.git().tryRun(['rev-parse', '--verify', '--quiet', 'HEAD'])) || null,
      myCommitsSince: async (base) => {
        const author = identity.email ?? identity.name;
        const out = await services!.git().tryRun(['log', '--format=%H', `--author=${author}`, '-n', '50', `${base}..HEAD`]);
        return out ? out.split('\n') : [];
      },
      fileCommits: async (file) => {
        const out = await services!.git().tryRun(['log', '--format=%H', '-n', '50', '--', file]);
        return out ? out.split('\n') : [];
      },
      readFile: (file) => readFile(file, 'utf8').catch(() => null),
      config,
      now: () => new Date(),
      log: (m) => log.write(`${adapter.name} ${event!.kind}: ${m}`),
    });
    await log.write(`${adapter.name} ${event.kind} session=${event.sessionId} ok ${Date.now() - started}ms`);
    return adapter.render(event, result);
  } catch (err) {
    const message = err instanceof Error ? (err.stack ?? err.message) : String(err);
    const where = event ? `${event.kind} session=${event.sessionId}` : 'parse';
    const log = await services?.log().catch(() => undefined);
    if (log) await log.write(`${adapter.name} ${where} FAILED ${Date.now() - started}ms: ${message}`);
    if (process.env.STICKY_DEBUG || !log) process.stderr.write(`sticky-note hook error (${where}): ${message}\n`);
    return '';
  }
}

/** Paths from `git status --porcelain -z` (renames give the new path). */
export function parseStatusZ(out: string): string[] {
  const parts = out.split('\0');
  const files: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]!;
    if (entry.length < 4) continue;
    files.push(entry.slice(3));
    if (entry[0] === 'R' || entry[0] === 'C') i++; // next part is the old path
  }
  return files;
}
