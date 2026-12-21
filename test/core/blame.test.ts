import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { attributeRanges, lineAttribution, parseBlamePorcelain } from '../../src/core/blame.js';
import { createThread, type Thread } from '../../src/core/thread.js';
import { cleanupTmpDirs, makeRepo } from '../helpers/repo.js';

afterEach(cleanupTmpDirs);

const author = { name: 'Alice', email: 'alice@example.com' };
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const ZERO = '0'.repeat(40);

function thread(title: string, commits: string[], updatedAt = '2026-12-01T00:00:00.000Z'): Thread {
  return { ...createThread({ title, author, branch: 'main' }), commits, updatedAt };
}

describe('parseBlamePorcelain', () => {
  it('reads the final line number and commit for each line', () => {
    const raw = [`${A} 1 1 2`, 'author Alice', 'summary x', '\tfirst', `${A} 2 2`, '\tsecond', `${B} 5 3 1`, '\tthird'].join('\n');
    expect(parseBlamePorcelain(raw)).toEqual([
      { line: 1, sha: A },
      { line: 2, sha: A },
      { line: 3, sha: B },
    ]);
  });
});

describe('attributeRanges', () => {
  it('groups consecutive lines from one commit and attaches the thread that recorded it', () => {
    const lines = [
      { line: 1, sha: A },
      { line: 2, sha: A },
      { line: 3, sha: B },
      { line: 4, sha: ZERO },
    ];
    const ranges = attributeRanges(lines, [thread('Auth', [A])]);
    expect(ranges.map((r) => [r.start, r.end, r.thread?.title ?? null, r.uncommitted])).toEqual([
      [1, 2, 'Auth', false],
      [3, 3, null, false],
      [4, 4, null, true],
    ]);
  });

  it('prefers the most recently updated thread when several recorded the same commit', () => {
    const older = thread('Older', [A], '2026-11-01T00:00:00.000Z');
    const newer = thread('Newer', [A], '2026-12-01T00:00:00.000Z');
    expect(attributeRanges([{ line: 1, sha: A }], [newer, older])[0]!.thread?.title).toBe('Newer');
  });
});

describe('lineAttribution (real git)', () => {
  it('maps a committed line to the thread that owns its commit, and leaves other lines unattributed', async () => {
    const { dir, git } = await makeRepo();
    await writeFile(path.join(dir, 'app.ts'), 'one\ntwo\n');
    await git.run(['add', 'app.ts']);
    await git.run(['commit', '--quiet', '-m', 'add app']);
    const sha = await git.run(['rev-parse', 'HEAD']);
    await writeFile(path.join(dir, 'app.ts'), 'one\ntwo\nthree\n');
    await git.run(['commit', '--quiet', '-am', 'human edit']);

    const ranges = await lineAttribution(git, 'app.ts', [thread('Scaffold app', [sha])]);
    expect(ranges.map((r) => [r.start, r.end, r.thread?.title ?? null])).toEqual([
      [1, 2, 'Scaffold app'],
      [3, 3, null],
    ]);
    const one = await lineAttribution(git, 'app.ts', [thread('Scaffold app', [sha])], { start: 2 });
    expect(one).toHaveLength(1);
    expect(one[0]!.thread?.title).toBe('Scaffold app');
  });
});
