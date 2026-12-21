import { renderTranscript, stripAnsi } from '../../core/transcript.js';
import { defineCommand } from '../command.js';
import { requireThread } from './shared.js';

export const transcriptCommand = defineCommand({
  name: 'transcript',
  summary: "Read the conversation behind a thread",
  description:
    'Shows the captured session transcripts for a thread: the prompts and replies, with tool calls marked. ' +
    'Secrets were redacted at capture time when redactTranscripts is on. Use --raw for the full JSONL.',
  args: [{ name: 'id', description: 'Thread id or unique prefix', required: true }],
  options: {
    list: { type: 'boolean', description: 'List the sessions with their line counts, without showing content' },
    raw: { type: 'boolean', description: 'Print the untouched transcript JSONL' },
  },
  examples: ['sticky-note transcript m2abc1', 'sticky-note transcript m2abc1 --list', 'sticky-note transcript m2abc1 --raw > session.jsonl'],

  async run({ out, services }, { args, options }) {
    const store = await services.store();
    const thread = await requireThread(store, args.id!);
    const refs = await store.listTranscripts(thread.id);
    const sessions = await Promise.all(
      refs.map(async (ref) => ({ sessionId: ref.sessionId, content: await store.readTranscript(ref) })),
    );

    out.json({ ok: true, threadId: thread.id, sessions: options.list ? sessions.map(({ sessionId, content }) => ({ sessionId, lines: content.split('\n').filter(Boolean).length })) : sessions });
    if (sessions.length === 0) {
      out.print(`No transcript captured for "${thread.title}" yet.`);
      out.print(out.style('Transcripts are saved when a session ends, and only if captureTranscripts is on in .sticky-note/config.json.', 'dim'));
      return;
    }
    if (options.list) {
      out.table(
        sessions.map(({ sessionId, content }) => [sessionId, String(content.split('\n').filter(Boolean).length)]),
        ['SESSION', 'LINES'],
      );
      return;
    }
    for (const { sessionId, content } of sessions) {
      out.print(out.style(`── session ${sessionId}`, 'dim'));
      out.print(options.raw ? stripAnsi(content) : renderTranscript(content));
    }
  },
});
