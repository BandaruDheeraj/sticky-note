import { redactSecrets } from '../../core/redact.js';
import { convertV3Thread, v3SessionIds, v3Threads, v3TranscriptContent } from '../../core/migrate-v3.js';
import { defineCommand } from '../command.js';
import { CliError } from '../errors.js';

const DEFAULT_V3_BRANCH = 'sticky-note/data';

export const migrateV3Command = defineCommand({
  name: 'migrate-v3',
  summary: 'Import threads and transcripts from a v3 data branch',
  description:
    'Reads sticky-note.json and transcripts/ from the v3 data branch and saves them as v4 threads. Threads already here are ' +
    'skipped, so it is safe to re-run. Transcripts are attached to their thread through the session ids. v3 audit entries are ' +
    'not imported: their event types have no v4 equivalent, and the v3 branch keeps them.',
  options: {
    branch: { type: 'string', valueName: '<name>', description: `The v3 data branch (default: ${DEFAULT_V3_BRANCH})` },
    'dry-run': { type: 'boolean', description: 'Count what would be imported without writing anything' },
  },
  examples: ['sticky-note migrate-v3 --dry-run', 'sticky-note migrate-v3', 'sticky-note migrate-v3 --branch my-team/data'],

  async run({ out, services }, { options }) {
    const branch = options.branch ?? DEFAULT_V3_BRANCH;
    const git = services.git();
    const [store, { config }] = await Promise.all([services.store(), services.config()]);

    const index = await git.tryRun(['show', `${branch}:sticky-note.json`]);
    if (index === null) {
      throw new CliError(`No v3 data found on branch "${branch}"`, 1, 'Pass the v3 data branch with --branch, or fetch it first.');
    }
    const now = new Date();
    const v3 = v3Threads(JSON.parse(index));
    const { threads: existing } = await store.list();
    const existingIds = new Set(existing.map((t) => t.id));
    const toImport = v3.filter((raw) => !existingIds.has(String(raw.id)));
    const converted = toImport.map((raw) => ({ raw, thread: convertV3Thread(raw, now) }));

    // Transcripts belong to the thread that owns their session id.
    const threadBySession = new Map<string, string>();
    // Expired threads are tombstones: their content, transcripts included, is not brought back.
    for (const { raw, thread } of converted) {
      if (thread.status === 'expired') continue;
      for (const sid of v3SessionIds(raw)) threadBySession.set(sid, thread.id);
    }
    const transcriptFiles = ((await git.tryRun(['ls-tree', '-r', '--name-only', branch, '--', 'transcripts'])) ?? '').split('\n').filter((f) => f.endsWith('.jsonl'));
    const transcripts: { threadId: string; sessionId: string; file: string }[] = [];
    let unmatched = 0;
    for (const file of transcriptFiles) {
      const sessionId = file.slice('transcripts/'.length, -'.jsonl'.length);
      const threadId = threadBySession.get(sessionId);
      if (threadId) transcripts.push({ threadId, sessionId, file });
      else unmatched++;
    }

    const expired = converted.filter(({ thread }) => thread.status === 'expired').length;
    const summary = {
      ok: true,
      dryRun: Boolean(options['dry-run']),
      branch,
      threadsFound: v3.length,
      threadsImported: converted.length,
      threadsAlreadyHere: v3.length - converted.length,
      expiredAsTombstones: expired,
      transcriptsImported: transcripts.length,
      transcriptsWithoutThread: unmatched,
    };
    out.json(summary);
    out.print(
      `${summary.dryRun ? 'Would import' : 'Imported'} ${converted.length} thread(s) (${expired} expired) and ${transcripts.length} transcript(s) from ${branch}. ` +
        `${summary.threadsAlreadyHere} already here, ${unmatched} transcript(s) with no thread.`,
    );
    if (summary.dryRun) return;

    for (const { thread } of converted) await store.save(thread, `thread ${thread.id}: imported from v3`);
    let skipped = 0;
    for (const { threadId, sessionId, file } of transcripts) {
      const raw = await git.run(['show', `${branch}:${file}`]);
      const content = v3TranscriptContent(raw, (text) => (config.redactTranscripts ? redactSecrets(text) : text));
      if (content === null) {
        skipped++;
        continue;
      }
      await store.saveTranscript(threadId, sessionId, content, `transcript ${threadId}: imported from v3 session ${sessionId}`);
    }
    if (skipped) out.warn(`${skipped} transcript file(s) were not in the expected v3 format and were skipped.`);
  },
});
