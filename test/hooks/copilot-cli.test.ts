import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { copilotCliAdapter } from '../../src/hooks/adapters/copilot-cli.js';
import { ADAPTERS } from '../../src/hooks/adapters/index.js';
import { installCopilotCliHooks } from '../../src/hooks/install/copilot-cli.js';
import { runCli } from '../helpers/cli.js';
import { cleanupTmpDirs, makeRepo } from '../helpers/repo.js';

afterEach(cleanupTmpDirs);

// Payload shapes follow the field names v3's Copilot hook scripts read (see the adapter header).
const base = { cwd: '/repo', sessionId: 'loader-1' };

describe('copilotCliAdapter.parse', () => {
  it('is registered for run-hook copilot-cli', () => {
    expect(ADAPTERS['copilot-cli']).toBe(copilotCliAdapter);
  });

  it('maps Copilot hook events to neutral events', () => {
    expect(copilotCliAdapter.parse({ ...base, hook_event_name: 'sessionStart', source: 'new' })).toEqual({
      agent: 'copilot-cli', sessionId: 'loader-1', cwd: '/repo', kind: 'session-start', source: 'new',
    });
    expect(copilotCliAdapter.parse({ ...base, hook_event_name: 'userPromptSubmitted', prompt: 'fix auth' })).toEqual({
      agent: 'copilot-cli', sessionId: 'loader-1', cwd: '/repo', kind: 'prompt', prompt: 'fix auth',
    });
    // Copilot's sessionEnd fires after every turn, so it commits (turn-end) rather than ending the session.
    expect(copilotCliAdapter.parse({ ...base, hook_event_name: 'sessionEnd', reason: 'complete' })).toEqual({
      agent: 'copilot-cli', sessionId: 'loader-1', cwd: '/repo', kind: 'turn-end',
    });
  });

  it('returns null for events with no neutral equivalent', () => {
    expect(copilotCliAdapter.parse({ ...base, hook_event_name: 'errorOccurred', error: { message: 'boom' } })).toBeNull();
    expect(copilotCliAdapter.parse({ ...base, hook_event_name: 'SessionStart' })).toBeNull(); // Claude Code casing
  });

  it('accepts tool args as an object or a JSON string, and renames edit tools', () => {
    expect(copilotCliAdapter.parse({ ...base, hook_event_name: 'preToolUse', toolName: 'edit', toolArgs: '{"path":"src/a.ts"}' })).toMatchObject({
      kind: 'tool-before', toolName: 'Edit', toolInput: { path: 'src/a.ts', file_path: 'src/a.ts' },
    });
    expect(copilotCliAdapter.parse({ ...base, hook_event_name: 'postToolUse', toolName: 'create', toolArgs: { file_path: 'b.ts' } })).toMatchObject({
      kind: 'tool-used', toolName: 'Write', toolInput: { file_path: 'b.ts' },
    });
    // Non-edit tools keep their name; unparseable args become {}.
    expect(copilotCliAdapter.parse({ ...base, hook_event_name: 'postToolUse', toolName: 'bash', toolArgs: 'not json' })).toMatchObject({
      kind: 'tool-used', toolName: 'bash', toolInput: {},
    });
  });

  it('falls back to COPILOT_LOADER_PID when the payload has no session id', () => {
    const previous = process.env.COPILOT_LOADER_PID;
    process.env.COPILOT_LOADER_PID = '4242';
    try {
      expect(copilotCliAdapter.parse({ hook_event_name: 'sessionEnd', cwd: '/repo' })).toMatchObject({ sessionId: '4242' });
    } finally {
      if (previous === undefined) delete process.env.COPILOT_LOADER_PID;
      else process.env.COPILOT_LOADER_PID = previous;
    }
  });
});

describe('copilotCliAdapter.render', () => {
  it('writes additionalContext only for session-start and prompt', () => {
    const prompt = copilotCliAdapter.parse({ ...base, hook_event_name: 'userPromptSubmitted', prompt: 'hi' })!;
    expect(JSON.parse(copilotCliAdapter.render(prompt, { context: 'thread context' }))).toEqual({ additionalContext: 'thread context' });

    const pre = copilotCliAdapter.parse({ ...base, hook_event_name: 'preToolUse', toolName: 'edit', toolArgs: {} })!;
    expect(copilotCliAdapter.render(pre, { context: 'ignored' })).toBe('');
  });

  it('prints nothing when there is no context', () => {
    const start = copilotCliAdapter.parse({ ...base, hook_event_name: 'sessionStart' })!;
    expect(copilotCliAdapter.render(start, {})).toBe('');
    expect(copilotCliAdapter.render(start, { notice: 'shown to the person' })).toBe('');
  });
});

describe('installCopilotCliHooks', () => {
  const file = (dir: string) => path.join(dir, '.github', 'hooks', 'hooks.json');

  it('is idempotent and preserves unrelated entries and events', async () => {
    const { dir } = await makeRepo();
    await mkdir(path.join(dir, '.github', 'hooks'), { recursive: true });
    await writeFile(
      file(dir),
      JSON.stringify({
        version: 1,
        hooks: {
          errorOccurred: [{ type: 'command', bash: 'my-error-logger', powershell: 'my-error-logger' }],
          preToolUse: [{ type: 'command', bash: 'npm run lint-staged', powershell: 'npm run lint-staged' }],
          // v3 entry: replaced, not duplicated
          sessionStart: [{ type: 'command', bash: 'COPILOT_CLI=1 node ".claude/hooks/session-start.js" --copilot-cli', powershell: 'x' }],
        },
      }),
    );

    expect((await installCopilotCliHooks(dir, 'sn')).changed).toBe(true);
    const config = JSON.parse(await readFile(file(dir), 'utf8'));

    expect(config.version).toBe(1);
    expect(config.hooks.errorOccurred).toEqual([{ type: 'command', bash: 'my-error-logger', powershell: 'my-error-logger' }]);
    expect(config.hooks.preToolUse).toEqual([
      { type: 'command', bash: 'npm run lint-staged', powershell: 'npm run lint-staged' },
      { type: 'command', bash: 'sn run-hook copilot-cli --event preToolUse', powershell: 'sn run-hook copilot-cli --event preToolUse' },
    ]);
    expect(config.hooks.sessionStart).toEqual([
      { type: 'command', bash: 'sn run-hook copilot-cli --event sessionStart', powershell: 'sn run-hook copilot-cli --event sessionStart' },
    ]);
    expect(Object.keys(config.hooks).sort()).toEqual(
      ['errorOccurred', 'postToolUse', 'preToolUse', 'sessionEnd', 'sessionStart', 'userPromptSubmitted'],
    );

    expect((await installCopilotCliHooks(dir, 'sn')).changed).toBe(false);
    await installCopilotCliHooks(dir, 'node dist/cli.js'); // switching command replaces, doesn't duplicate
    const switched = JSON.parse(await readFile(file(dir), 'utf8'));
    expect(switched.hooks.sessionStart).toEqual([
      { type: 'command', bash: 'node dist/cli.js run-hook copilot-cli --event sessionStart', powershell: 'node dist/cli.js run-hook copilot-cli --event sessionStart' },
    ]);
  });

  it('creates the file when none exists', async () => {
    const { dir } = await makeRepo();
    expect((await installCopilotCliHooks(dir, 'sn')).changed).toBe(true);
    expect(existsSync(file(dir))).toBe(true);
    expect(JSON.parse(await readFile(file(dir), 'utf8')).hooks.userPromptSubmitted).toHaveLength(1);
  });

  it('refuses invalid JSON without overwriting it', async () => {
    const { dir } = await makeRepo();
    await mkdir(path.join(dir, '.github', 'hooks'), { recursive: true });
    await writeFile(file(dir), '{ not json');
    await expect(installCopilotCliHooks(dir, 'sn')).rejects.toThrow(/not valid JSON/);
    expect(await readFile(file(dir), 'utf8')).toBe('{ not json');
  });
});

describe('init --copilot', () => {
  it('installs Copilot hooks only when asked, and Claude Code hooks stay the default', async () => {
    const { dir } = await makeRepo();
    expect((await runCli(['init', '--skip-mcp'], { cwd: dir })).code).toBe(0);
    expect(existsSync(path.join(dir, '.claude', 'settings.json'))).toBe(true);
    expect(existsSync(path.join(dir, '.github', 'hooks', 'hooks.json'))).toBe(false);

    expect((await runCli(['init', '--skip-mcp', '--copilot'], { cwd: dir })).code).toBe(0);
    const config = JSON.parse(await readFile(path.join(dir, '.github', 'hooks', 'hooks.json'), 'utf8'));
    expect(config.hooks.preToolUse[0].bash).toMatch(/run-hook copilot-cli --event preToolUse$/);
  });
});
