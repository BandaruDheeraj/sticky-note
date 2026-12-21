import type { Git } from './git.js';
import type { Thread } from './thread.js';

/** One line of `git blame`: the commit that last changed it. */
export interface BlameLine {
  line: number;
  sha: string;
}

/** Consecutive lines last changed by the same commit, with the thread that commit belongs to (if any). */
export interface BlameRange {
  start: number;
  end: number;
  sha: string;
  /** Not committed yet, so no thread can have recorded it. */
  uncommitted: boolean;
  thread: Thread | null;
}

const HEADER = /^([0-9a-f]{40}) \d+ (\d+)/;

/** Parse `git blame --line-porcelain` output, which has a header line for every source line. */
export function parseBlamePorcelain(raw: string): BlameLine[] {
  const lines: BlameLine[] = [];
  for (const row of raw.split('\n')) {
    const m = HEADER.exec(row);
    if (m) lines.push({ line: Number(m[2]), sha: m[1]! });
  }
  return lines;
}

/** Group blame lines into ranges and attach each commit's thread, preferring the most recently updated one. */
export function attributeRanges(lines: BlameLine[], threads: Thread[]): BlameRange[] {
  const ranges: BlameRange[] = [];
  for (const { line, sha } of lines) {
    const last = ranges.at(-1);
    if (last && last.sha === sha && last.end === line - 1) {
      last.end = line;
      continue;
    }
    ranges.push({ start: line, end: line, sha, uncommitted: /^0+$/.test(sha), thread: null });
  }
  for (const range of ranges) range.thread = threadForCommit(threads, range.sha);
  return ranges;
}

/**
 * Blame a file (optionally a line range) and attribute each range to a thread.
 * `file` is relative to the git's working directory.
 */
export async function lineAttribution(git: Git, file: string, threads: Thread[], lines?: { start: number; end?: number }): Promise<BlameRange[]> {
  const args = ['blame', '--line-porcelain'];
  if (lines) args.push('-L', `${lines.start},${lines.end ?? lines.start}`);
  const raw = await git.run([...args, '--', file]);
  return attributeRanges(parseBlamePorcelain(raw), threads);
}

function threadForCommit(threads: Thread[], sha: string): Thread | null {
  let best: Thread | null = null;
  for (const t of threads) {
    if (!t.commits.includes(sha)) continue;
    if (!best || t.updatedAt > best.updatedAt) best = t;
  }
  return best;
}
