import { overlapsFor } from '../../surfacing/queries.js';
import { renderClaimWarning, renderOverlapWarning } from '../../surfacing/render.js';
import type { Git } from '../../core/git.js';
import { repoRelative } from '../../hooks/edited-files.js';
import { defineCommand } from '../command.js';
import { UsageError } from '../errors.js';

export const overlapCommand = defineCommand({
  name: 'overlap',
  summary: 'Check whether teammates are working on files',
  description:
    'Reports files that a teammate has claimed or that are part of their open thread. With no files given, checks the files ' +
    'with uncommitted changes in this repo.',
  args: [{ name: 'files', description: 'Files to check (default: files with uncommitted changes)', variadic: true }],
  examples: ['sticky-note overlap', 'sticky-note overlap src/auth.ts src/db.ts'],

  async run({ out, services, cwd }, { rest }) {
    const [repoRoot, store, me] = await Promise.all([services.repoRoot(), services.store(), services.identity()]);
    const git = services.git();

    const paths = rest.length ? toRepoPaths(rest, cwd, repoRoot) : await changedFiles(git);
    if (paths.length === 0) {
      out.json({ ok: true, checked: [], overlaps: [] });
      return out.print('No changed files to check.');
    }

    const [{ threads }, claimSets] = await Promise.all([store.list(), store.listClaims()]);
    const overlaps = overlapsFor(paths, threads, claimSets, { me, now: new Date() });
    out.json({
      ok: true,
      checked: paths,
      overlaps: overlaps.map((o) => ({ file: o.file, claims: o.claims, threads: o.threads.map((t) => ({ id: t.id, title: t.title, status: t.status })) })),
    });
    if (overlaps.length === 0) return out.print(`No overlaps: no teammate has claimed or is working on ${paths.join(', ')}.`);

    const now = new Date();
    for (const o of overlaps) {
      if (o.claims.length) out.print(renderClaimWarning(o.file, o.claims, now));
      if (o.threads.length) out.print(renderOverlapWarning(o.file, o.threads, now));
    }
  },
});

function toRepoPaths(files: string[], cwd: string, repoRoot: string): string[] {
  return [...new Set(files)].map((f) => {
    const rel = repoRelative(f, cwd, repoRoot);
    if (rel === null) throw new UsageError(`${f} is outside the repository`);
    return rel;
  });
}

/** Paths with uncommitted changes, relative to the repo root (which is how `git status` reports them). */
async function changedFiles(git: Git): Promise<string[]> {
  const out = (await git.tryRun(['status', '--porcelain', '--no-renames'])) ?? '';
  return [...new Set(out.split('\n').filter(Boolean).map((line) => line.slice(3).replace(/^"|"$/g, '')))];
}
