import { z } from 'zod';
import type { AgentAdapter, HookEvent } from '../events.js';

const AGENT = 'claude-code';

// Lenient: only the fields we use are required; unknown fields pass through.
const Payload = z
  .object({
    hook_event_name: z.string(),
    session_id: z.string(),
    cwd: z.string(),
    source: z.string().optional(),
    reason: z.string().optional(),
    prompt: z.string().optional(),
    tool_name: z.string().optional(),
    tool_input: z.record(z.unknown()).optional(),
    transcript_path: z.string().optional(),
    // PostToolUseFailure: `error` is the failure text, `is_interrupt` true when the user stopped the call.
    // Typed loosely so an unexpected shape degrades to "unknown error" instead of failing the hook.
    error: z.unknown().optional(),
    is_interrupt: z.unknown().optional(),
  })
  .passthrough();

/** Claude Code event names that `init` registers, in settings.json order. */
export const CLAUDE_CODE_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'SessionEnd'] as const;

/** Events whose stdout Claude Code can add to the model's context. */
const CONTEXT_EVENTS: Partial<Record<HookEvent['kind'], string>> = {
  'session-start': 'SessionStart',
  prompt: 'UserPromptSubmit',
  'tool-before': 'PreToolUse',
  'tool-used': 'PostToolUse',
};

export const claudeCodeAdapter: AgentAdapter = {
  name: AGENT,

  parse(raw) {
    const p = Payload.parse(raw);
    const base = { agent: AGENT, sessionId: p.session_id, cwd: p.cwd };
    switch (p.hook_event_name) {
      case 'SessionStart':
        return { ...base, kind: 'session-start', source: p.source ?? 'startup' };
      case 'UserPromptSubmit':
        return { ...base, kind: 'prompt', prompt: p.prompt ?? '' };
      case 'PreToolUse':
        return { ...base, kind: 'tool-before', toolName: p.tool_name ?? '', toolInput: p.tool_input ?? {} };
      case 'PostToolUse':
        return { ...base, kind: 'tool-used', toolName: p.tool_name ?? '', toolInput: p.tool_input ?? {} };
      case 'PostToolUseFailure':
        return {
          ...base,
          kind: 'tool-failed',
          toolName: p.tool_name ?? '',
          toolInput: p.tool_input ?? {},
          error: typeof p.error === 'string' ? p.error : p.error === undefined ? '' : JSON.stringify(p.error),
          interrupted: p.is_interrupt === true,
        };
      case 'Stop':
        return { ...base, kind: 'turn-end' };
      case 'SessionEnd':
        return { ...base, kind: 'session-end', reason: p.reason ?? 'other', transcriptPath: p.transcript_path };
      default:
        return null;
    }
  },

  render(event, result) {
    const hookEventName = CONTEXT_EVENTS[event.kind];
    const output: Record<string, unknown> = {};
    // systemMessage is shown to the person in the transcript; additionalContext only reaches the model.
    if (result.notice) output.systemMessage = result.notice;
    if (hookEventName && result.context) output.hookSpecificOutput = { hookEventName, additionalContext: result.context };
    return Object.keys(output).length ? JSON.stringify(output) : '';
  },
};
