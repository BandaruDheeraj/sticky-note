import { z } from 'zod';
import type { AgentAdapter, HookEvent } from '../events.js';

const AGENT = 'copilot-cli';

/**
 * Copilot CLI hook events that `init` registers in .github/hooks/hooks.json.
 * Copilot has no per-turn "stop" event, so sessionEnd maps to turn-end. v3's
 * notes say Copilot fires sessionEnd after every turn; session-end would drop
 * the local session state each time, while turn-end only commits.
 * errorOccurred has no neutral equivalent and is not installed.
 */
export const COPILOT_CLI_EVENTS = ['sessionStart', 'userPromptSubmitted', 'preToolUse', 'postToolUse', 'sessionEnd'] as const;

/**
 * Copilot tool names that edit files, mapped to the Claude Code names that
 * edited-files.ts already understands. The Copilot names come from v3's
 * WRITE_TOOLS sets; `view` (read) is not mapped because v3 never confirmed it.
 */
const EDIT_TOOL_NAMES: Record<string, string> = {
  edit: 'Edit',
  multi_edit: 'MultiEdit',
  write: 'Write',
  create: 'Write',
};

/** Path keys v3 accepted for file tools; the handlers only read `file_path`. */
const PATH_KEYS = ['filePath', 'path', 'file', 'filename'];

// Lenient: unknown fields pass through. Field names follow v3's Copilot hook scripts.
const Payload = z
  .object({
    hook_event_name: z.string(),
    session_id: z.string().optional(),
    sessionId: z.string().optional(),
    cwd: z.string(),
    source: z.string().optional(),
    reason: z.string().optional(),
    prompt: z.string().optional(),
    toolName: z.string().optional(),
    tool_name: z.string().optional(),
    // Copilot may send args as an object or as a JSON string; both are accepted.
    toolArgs: z.union([z.string(), z.record(z.unknown())]).optional(),
    tool_input: z.record(z.unknown()).optional(),
  })
  .passthrough();

/** Parse tool args, which may arrive as a JSON string. Unparseable args become {}. */
function toolArgs(value: string | Record<string, unknown> | undefined): Record<string, unknown> {
  if (typeof value === 'object' && value !== null) return value;
  if (typeof value !== 'string') return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Copilot's tool name and args, with edit tools renamed and their path copied to `file_path`. */
function toolCall(p: { toolName?: string; tool_name?: string; tool_input?: Record<string, unknown>; toolArgs?: string | Record<string, unknown> }) {
  const copilotName = p.toolName ?? p.tool_name ?? '';
  const input = p.tool_input ?? toolArgs(p.toolArgs);
  const name = EDIT_TOOL_NAMES[copilotName];
  if (!name || typeof input.file_path === 'string') return { toolName: name ?? copilotName, toolInput: input };
  const key = PATH_KEYS.find((k) => typeof input[k] === 'string');
  return { toolName: name, toolInput: key ? { ...input, file_path: input[key] } : input };
}

/** Context goes to the model on these events only; Copilot ignores it elsewhere. */
const CONTEXT_EVENTS: ReadonlySet<HookEvent['kind']> = new Set(['session-start', 'prompt']);

export const copilotCliAdapter: AgentAdapter = {
  name: AGENT,

  parse(raw) {
    const p = Payload.parse(raw);
    // The session id is not in every v3-era payload; COPILOT_LOADER_PID is unique per session (v3 sticky-utils).
    const sessionId = p.session_id ?? p.sessionId ?? process.env.COPILOT_LOADER_PID ?? 'unknown';
    const base = { agent: AGENT, sessionId, cwd: p.cwd };
    switch (p.hook_event_name) {
      case 'sessionStart':
        return { ...base, kind: 'session-start', source: p.source ?? 'startup' };
      case 'userPromptSubmitted':
        return { ...base, kind: 'prompt', prompt: p.prompt ?? '' };
      case 'preToolUse':
        return { ...base, kind: 'tool-before', ...toolCall(p) };
      case 'postToolUse':
        return { ...base, kind: 'tool-used', ...toolCall(p) };
      case 'sessionEnd':
        return { ...base, kind: 'turn-end' };
      default:
        return null;
    }
  },

  render(event, result) {
    if (!result.context || !CONTEXT_EVENTS.has(event.kind)) return '';
    // Copilot reads `additionalContext`; any other key is silently ignored (v3 docs).
    return JSON.stringify({ additionalContext: result.context });
  },
};
