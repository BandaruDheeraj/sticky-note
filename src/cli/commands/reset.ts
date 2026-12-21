import { defineCommand } from '../command.js';
import { UsageError } from '../errors.js';

export const resetCommand = defineCommand({
  name: 'reset',
  summary: 'Delete all threads and transcripts from the data branch',
  description:
    'Destructive and shared: the deletion is committed and pushed, so it removes every thread and transcript for the whole team. ' +
    'The audit trail is deleted too unless --keep-audit is given. Claims are not touched. Requires --force. ' +
    'A teammate who edited a thread without syncing since can bring it back on their next sync, so ask them to sync first.',
  options: {
    force: { type: 'boolean', description: 'Confirm the deletion' },
    'keep-audit': { type: 'boolean', description: 'Keep the audit trail' },
  },
  examples: ['sticky-note reset --force', 'sticky-note reset --force --keep-audit'],

  async run({ out, services }, { options }) {
    if (!options.force) {
      throw new UsageError('reset deletes every thread and transcript for the whole team', 'Re-run with --force to confirm.');
    }
    const store = await services.store();
    const { threads } = await store.list();
    const keepAudit = Boolean(options['keep-audit']);
    await store.wipe({ keepAudit });

    out.json({ ok: true, deletedThreads: threads.length, keptAudit: keepAudit });
    out.success(`Deleted ${threads.length} thread(s)${keepAudit ? ' (audit trail kept)' : ' and the audit trail'}. Run "sticky-note sync" to share the deletion.`);
  },
});
