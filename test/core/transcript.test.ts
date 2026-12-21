import { describe, expect, it } from 'vitest';
import { parseTranscript, renderTranscript } from '../../src/core/transcript.js';

const jsonl = [
  JSON.stringify({ type: 'permission-mode', sessionId: 's' }),
  JSON.stringify({ type: 'user', message: { role: 'user', content: 'Fix the login redirect' } }),
  JSON.stringify({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'Looking at auth.' }, { type: 'tool_use', name: 'Edit' }] },
  }),
  'not json at all',
  JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } }),
].join('\n');

describe('transcript rendering', () => {
  it('keeps prompts, replies and tool-call markers, and skips metadata, thinking and broken lines', () => {
    expect(parseTranscript(jsonl)).toEqual([
      { role: 'user', text: 'Fix the login redirect' },
      { role: 'assistant', text: 'Looking at auth. [tool: Edit]' },
    ]);
  });

  it('renders one line per turn', () => {
    expect(renderTranscript(jsonl)).toBe('user: Fix the login redirect\nagent: Looking at auth. [tool: Edit]');
  });
});
