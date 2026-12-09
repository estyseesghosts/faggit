/** Safe on-disk reads for :worktree (containment checks). */
import { lstat, readlink, realpath, readFile } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import type { Repo } from '../context';

/** Result of containment validation. */
export type WorktreeCheck =
  | { ok: true; absPath: string; isSymlink: boolean; linkTarget: string | null }
  | { ok: false; status: number; message: string };

function rejectSegments(relPath: string): string | null {
  if (relPath.includes('\0')) return 'Path contains NUL';
  if (relPath.startsWith('/')) return 'Absolute paths are not allowed';
  if (relPath === '') return null;
  const segs = relPath.split('/');
  for (const s of segs) {
    if (s === '' || s === '.' || s === '..') return 'Path contains empty, dot, or dot-dot segment';
  }
  if (segs[0] === '.git') return 'Paths inside .git are not accessible';
  return null;
}

/**
 * Validates a :worktree relative path.
 * lstats each segment; follows symlinks only if realpath stays inside worktree.
 */
export async function validateWorktreePath(repo: Repo, relPath: string): Promise<WorktreeCheck> {
  if (!repo.worktreePath) return { ok: false, status: 404, message: 'Bare repository has no working tree' };
  const bad = rejectSegments(relPath);
  if (bad) return { ok: false, status: 400, message: bad };
  const rootAbs = resolve(repo.worktreePath);
  let rootReal = rootAbs;
  try { rootReal = await realpath(rootAbs); } catch { /* keep */ }
  if (!relPath) return { ok: true, absPath: rootAbs, isSymlink: false, linkTarget: null };
  const segs = relPath.split('/');
  let cur = rootAbs;
  for (let i = 0; i < segs.length; i++) {
    cur = join(cur, segs[i]);
    let st;
    try { st = await lstat(cur); } catch {
      // Missing final segment (deleted tracked file): allow as not-ok handled by caller via listing; here 404.
      return { ok: false, status: 404, message: 'Path does not exist on disk' };
    }
    if (st.isSymbolicLink()) {
      const isFinal = i === segs.length - 1;
      let target = '';
      try { target = await readlink(cur); } catch { target = ''; }
      let targetReal = '';
      try { targetReal = await realpath(cur); } catch { targetReal = ''; }
      const inside = targetReal === rootReal || targetReal.startsWith(rootReal + sep);
      if (isFinal) {
        return { ok: true, absPath: cur, isSymlink: true, linkTarget: targetReal && inside ? target : target };
      }
      if (!inside) return { ok: false, status: 404, message: 'Symlink escapes the working tree' };
      cur = targetReal;
    }
  }
  // Reject inside gitDir.
  const gitReal = resolve(repo.gitDir);
  if (resolve(cur) === gitReal || resolve(cur).startsWith(gitReal + sep)) {
    return { ok: false, status: 400, message: 'Path is inside the git directory' };
  }
  // Final realpath containment (for non-symlink finals too).
  try {
    const finalReal = await realpath(cur);
    if (!(finalReal === rootReal || finalReal.startsWith(rootReal + sep))) {
      return { ok: false, status: 404, message: 'Path escapes the working tree' };
    }
  } catch {
    return { ok: false, status: 404, message: 'Path does not exist on disk' };
  }
  return { ok: true, absPath: cur, isSymlink: false, linkTarget: null };
}

/** Reads a regular file from disk, capped; returns null for non-regular. */
export async function readWorktreeFile(absPath: string, maxBytes: number): Promise<{ bytes: Uint8Array; truncated: boolean; size: number } | null> {
  const st = await lstat(absPath);
  if (!st.isFile()) return null;
  const size = st.size;
  const buf = await readFile(absPath);
  if (buf.length > maxBytes) return { bytes: buf.slice(0, maxBytes), truncated: true, size };
  return { bytes: new Uint8Array(buf), truncated: false, size };
}

/** True if path exists on disk. */
export async function worktreeExists(repo: Repo, relPath: string): Promise<boolean> {
  if (!repo.worktreePath) return false;
  try { await lstat(join(repo.worktreePath, relPath)); return true; } catch { return false; }
}
