import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { COPILOT_CLI_EVENTS } from '../adapters/copilot-cli.js';
import { DEFAULT_HOOK_COMMAND } from './claude-code.js';

export const COPILOT_HOOKS_PATH = path.join('.github', 'hooks', 'hooks.json');

interface HookEntry {
  type: string;
  bash?: string;
  powershell?: string;
  [key: string]: unknown;
}

/**
 * Recognizes our own hooks so re-running init replaces them: any command ending
 * in `run-hook copilot-cli` (whatever --hook-command was), plus v3's
 * `node .claude/hooks/<script>.js --copilot-cli` entries.
 */
const isOurs = (entry: HookEntry) =>
  [entry.bash, entry.powershell].some(
    (command) => typeof command === 'string' && (/\brun-hook copilot-cli( --event \w+)?$/.test(command) || /\.claude\/hooks\/[\w.-]+\.js"?\s+--copilot-cli/.test(command)),
  );

/**
 * Merge sticky-note hooks into .github/hooks/hooks.json, preserving everything
 * else in the file (other events, other entries, the version key). Idempotent.
 */
export async function installCopilotCliHooks(repoRoot: string, hookCommand = DEFAULT_HOOK_COMMAND): Promise<{ file: string; changed: boolean }> {
  const file = path.join(repoRoot, COPILOT_HOOKS_PATH);
  const before = await readFile(file, 'utf8').catch((err: NodeJS.ErrnoException) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });

  let config: { version?: number; hooks?: Record<string, HookEntry[]>; [key: string]: unknown };
  try {
    config = before ? JSON.parse(before) : {};
  } catch {
    throw new Error(`${COPILOT_HOOKS_PATH} is not valid JSON; fix it and re-run init`);
  }

  const hooks = config.hooks ?? {};
  // The event name rides on the command line, so a payload without hook_event_name still routes correctly.
  for (const event of COPILOT_CLI_EVENTS) {
    const command = `${hookCommand} run-hook copilot-cli --event ${event}`;
    const kept = (hooks[event] ?? []).filter((entry) => !isOurs(entry));
    hooks[event] = [...kept, { type: 'command', bash: command, powershell: command }];
  }

  const after = `${JSON.stringify({ version: 1, ...config, hooks }, null, 2)}\n`;
  if (after === before) return { file, changed: false };
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, after);
  return { file, changed: true };
}
