import { GitError } from '../../core/git.js';
import { lineAttribution } from '../../core/blame.js';
import { defineCommand } from '../command.js';
import { CliError, UsageError } from '../errors.js';

export const blameCommand = defineCommand({
  name: 'blame',
  summary: 'See which thread wrote each line of a file',
  description:
    'Runs git blame and maps each line to the thread whose agent session made the commit. Lines from commits made ' +
    'outside a sticky-note session show as "no thread". Run "sticky-note transcript <id>" to read the conversation behind a line.',
  args: [{ name: 'file', description: 'File to blame, relative to the current directory', required: true }],
  options: {
    lines: { type: 'string', valueName: '<a-b>', description: 'Only these lines, e.g. 10-40 or 12' },
  },
  examples: ['sticky-note blame src/auth.ts', 'sticky-note blame src/auth.ts --lines 40-80'],

  async run({ out, services }, { args, options }) {
    const lines = parseLines(options.lines);
    const file = args.file!;
    const { threads } = await (await services.store()).list();

    let ranges;
    try {
      ranges = await lineAttribution(services.git(), file, threads, lines);
    } catch (err) {
      if (err instanceof GitError) throw new CliError(`Could not blame ${file}: ${err.stderr.trim()}`, 1, 'Check that the file is tracked by git.');
      throw err;
    }

    out.json({
      ok: true,
      file,
      ranges: ranges.map((r) => ({
        start: r.start,
        end: r.end,
        commit: r.sha,
        uncommitted: r.uncommitted,
        thread: r.thread ? { id: r.thread.id, title: r.thread.title, author: r.thread.author } : null,
      })),
    });
    if (ranges.length === 0) return out.print('Nothing to blame in that range.');

    out.table(
      ranges.map((r) => [
        r.start === r.end ? String(r.start) : `${r.start}-${r.end}`,
        r.thread ? out.style(r.thread.id, 'cyan') : '-',
        r.thread ? r.thread.title : r.uncommitted ? 'uncommitted' : 'no thread',
        r.thread ? r.thread.author.name : '-',
        r.uncommitted ? '-' : r.sha.slice(0, 7),
      ]),
      ['LINES', 'THREAD', 'TITLE', 'BY', 'COMMIT'],
    );
  },
});

function parseLines(value: string | undefined): { start: number; end?: number } | undefined {
  if (value === undefined) return undefined;
  const m = /^(\d+)(?:-(\d+))?$/.exec(value.trim());
  if (!m) throw new UsageError(`Invalid --lines "${value}"`, 'Use a line or a range, e.g. 12 or 10-40.');
  const start = Number(m[1]);
  const end = m[2] === undefined ? undefined : Number(m[2]);
  if (start < 1 || (end !== undefined && end < start)) throw new UsageError(`Invalid --lines "${value}"`, 'Line numbers start at 1 and the end must not be before the start.');
  return { start, end };
}
