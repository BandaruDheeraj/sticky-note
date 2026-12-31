import { planRetention } from '../../core/retention.js';
import { defineCommand } from '../command.js';

export const gcCommand = defineCommand({
  name: 'gc',
  summary: 'Mark idle threads stale, close empty ones, and expire old closed ones',
  description:
    'Active threads with no activity for staleDays become stale; they still show in the thread list until closed or resumed. ' +
    'Idle threads with no files, commits or failed approaches are closed after a day. ' +
    'Stuck threads are left alone. Closed threads idle for staleDays are expired: their notes, files, and transcripts are deleted, ' +
    'and only the id, author, and dates remain.',
  options: {
    'dry-run': { type: 'boolean', description: 'Show what would change without changing anything' },
  },
  examples: ['sticky-note gc --dry-run', 'sticky-note gc'],

  async run({ out, services }, { options }) {
    const [store, { config }] = await Promise.all([services.store(), services.config()]);
    const { threads } = await store.list();
    const plan = planRetention(threads, config.staleDays, new Date());
    const dryRun = Boolean(options['dry-run']);

    out.json({
      ok: true,
      dryRun,
      staleDays: config.staleDays,
      stale: plan.stale.map((t) => t.id),
      closed: plan.closed.map((t) => t.id),
      expired: plan.expired.map((t) => t.id),
    });

    if (!dryRun) {
      for (const thread of plan.stale) await store.save(thread, `thread ${thread.id}: stale`);
      for (const thread of plan.closed) await store.save(thread, `thread ${thread.id}: closed (nothing changed)`);
      for (const thread of plan.expired) {
        await store.save(thread, `thread ${thread.id}: expired`);
        await store.removeTranscripts(thread.id);
      }
      // A teammate's session may have saved a transcript after the thread expired; sweep those too.
      for (const thread of threads.filter((t) => t.status === 'expired')) {
        if ((await store.listTranscripts(thread.id)).length > 0) await store.removeTranscripts(thread.id);
      }
    }

    const verb = dryRun ? 'Would mark' : 'Marked';
    out.print(
      `${verb} ${plan.stale.length} thread(s) stale, ${dryRun ? 'close' : 'closed'} ${plan.closed.length} that changed nothing, ` +
        `and ${dryRun ? 'expire' : 'expired'} ${plan.expired.length} closed thread(s), after ${config.staleDays} days.`,
    );
    if (dryRun && plan.stale.length + plan.closed.length + plan.expired.length > 0) out.print(out.style('Run without --dry-run to apply.', 'dim'));
  },
});
