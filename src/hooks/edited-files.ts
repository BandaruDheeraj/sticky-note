import { realpathSync } from 'node:fs';
import path from 'node:path';

/** Tools that modify files, and the input field holding the path. */
const EDIT_TOOLS: Record<string, string> = {
  Edit: 'file_path',
  MultiEdit: 'file_path',
  Write: 'file_path',
  NotebookEdit: 'notebook_path',
};

/** Tools that only read a file. */
const READ_TOOLS: Record<string, string> = {
  Read: 'file_path',
};

export const EDIT_TOOL_NAMES = Object.keys(EDIT_TOOLS);
export const READ_TOOL_NAMES = Object.keys(READ_TOOLS);

/**
 * Repo-relative, POSIX-style paths of files a tool call edited. `roots` is the
 * repo's root, or all of its worktrees' roots, so an edit in another worktree of
 * the same repo still counts. Files outside them are ignored; they aren't shared context.
 */
export function editedFiles(toolName: string, toolInput: Record<string, unknown>, cwd: string, roots: string | string[]): string[] {
  return fileFromInput(EDIT_TOOLS[toolName], toolInput, cwd, roots);
}

/** Files a tool call read or edited. */
export function touchedFiles(toolName: string, toolInput: Record<string, unknown>, cwd: string, roots: string | string[]): string[] {
  return fileFromInput(EDIT_TOOLS[toolName] ?? READ_TOOLS[toolName], toolInput, cwd, roots);
}

function fileFromInput(field: string | undefined, toolInput: Record<string, unknown>, cwd: string, roots: string | string[]): string[] {
  const value = field ? toolInput[field] : undefined;
  if (typeof value !== 'string' || !value) return [];
  const rel = repoRelative(value, cwd, roots);
  return rel ? [rel] : [];
}

/**
 * Repo-relative POSIX path for `file` (absolute or relative to `cwd`), or null if it's outside
 * every root. With several roots (worktrees), the innermost one wins, so a worktree nested
 * inside the main checkout maps to its own paths.
 */
export function repoRelative(file: string, cwd: string, roots: string | string[]): string | null {
  // git reports the repo root with symlinks resolved (e.g. macOS /var → /private/var).
  const target = realPath(path.resolve(cwd, file));
  const inside = (Array.isArray(roots) ? roots : [roots])
    .map((root) => path.relative(realPath(root), target))
    .filter((rel) => rel && !rel.startsWith('..') && !path.isAbsolute(rel))
    .sort((a, b) => a.length - b.length);
  return inside[0] ? inside[0].split(path.sep).join('/') : null;
}

/** realpath that tolerates a missing leaf (e.g. a file that was just deleted). */
function realPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    const parent = path.dirname(p);
    return parent === p ? p : path.join(realPath(parent), path.basename(p));
  }
}
