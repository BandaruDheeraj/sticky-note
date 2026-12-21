/** One readable line of a session transcript: who said it, and what. */
export interface TranscriptEntry {
  role: 'user' | 'assistant';
  text: string;
}

/**
 * Pull the readable turns out of a raw Claude Code transcript (JSONL). Keeps
 * prompts, replies and a marker for each tool call; skips thinking, metadata
 * and tool output, which `--raw` still shows.
 */
export function parseTranscript(raw: string): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let obj: { type?: string; message?: { content?: unknown } };
    try {
      obj = JSON.parse(line);
    } catch {
      continue; // a truncated or foreign line should not hide the rest
    }
    if (obj.type !== 'user' && obj.type !== 'assistant') continue;
    const text = messageText(obj.message?.content);
    if (text) entries.push({ role: obj.type, text });
  }
  return entries;
}

export function renderTranscript(raw: string, maxChars = 400): string {
  return parseTranscript(raw)
    .map(({ role, text }) => `${role === 'user' ? 'user' : 'agent'}: ${truncate(text.trim().replace(/\s+/g, ' '), maxChars)}`)
    .join('\n');
}

/** Remove terminal control sequences, so teammate-written text can't rewrite the reader's screen. */
export function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-_]/g, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

function messageText(content: unknown): string {
  if (typeof content === 'string') return stripAnsi(content);
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content as { type?: string; text?: string; name?: string }[]) {
    if (block.type === 'text' && block.text) parts.push(stripAnsi(block.text));
    else if (block.type === 'tool_use') parts.push(`[tool: ${block.name ?? 'unknown'}]`);
  }
  return parts.join(' ');
}

function truncate(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max - 1).trimEnd()}…`;
}
