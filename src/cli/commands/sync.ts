import { planRetention } from '../../core/retention.js';
import { SyncConflictError } from '../../core/store/thread-store.js';
import { defineCommand } from '../command.js';
import { CliError } from '../errors.js';

export const syncCommand = defineCommand({
  name: 'sync',
  summary: 'Pull teammates\' threads and push yours',
  description:
    'Marks idle threads stale and closes idle threads that changed nothing (see gc), then fetches the data branch ' +
    'from the remote, rebases local thread commits onto it, and pushes.',

  async run({ out, services }) {
    const [store, { config }] = await Promise.all([services.store(), services.config()]);
    // Retention without expiry: nothing is deleted here, so it's safe on every (background) sync.
    const { threads } = await store.list();
    const plan = planRetention(threads, config.staleDays, new Date());
    for (const thread of plan.stale) await store.save(thread, `thread ${thread.id}: stale`);
    for (const thread of plan.closed) await store.save(thread, `thread ${thread.id}: closed (nothing changed)`);

    let result;
    try {
      result = await store.sync();
    } catch (err) {
      if (err instanceof SyncConflictError) throw new CliError(err.message, 1, 'Your local thread data is unchanged.');
      throw err;
    }

    out.json({ ok: true, ...result });
    if (result.skipped === 'no-remote') {
      out.warn(`No remote "${config.remote}" configured; threads are only stored locally.`);
      return;
    }
    out.success(`Synced ${config.dataBranch} with ${config.remote}: pulled ${result.pulled}, pushed ${result.pushed}${result.merged ? `, merged ${result.merged} thread(s)` : ''}`);
    if (result.discarded.length) {
      out.warn(`Expired by a teammate's gc while you had unsynced changes to them, so those changes were dropped: ${result.discarded.join(', ')}`);
    }
  },
});
