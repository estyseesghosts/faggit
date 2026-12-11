/** Safe on-disk reads for :worktree (containment checks). */
import { constants } from 'node:fs';
import { lstat, open, readlink, realpath } from 'node:fs/promises';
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

/** True if path equals base or lies under it (both already resolved/realpath'd). */
function isAtOrInside(path: string, base: string): boolean {
  return path === base || path.startsWith(base + sep);
}

/** realpath, falling back to the lexical resolved path when it does not exist. */
async function realpathOrResolve(path: string): Promise<string> {
  try { return await realpath(path); } catch { return resolve(path); }
}

/**
 * Validates a :worktree relative path.
 * lstats each segment; follows symlinks only if realpath stays inside worktree.
 * A final-segment symlink is accepted (flagged via isSymlink) only when its
 * resolved target also stays inside the worktree and outside the git dir;
 * escaping targets are rejected. Validation is a point-in-time snapshot, so
 * readers must still open with no-follow semantics (readWorktreeFile does).
 */
export async function validateWorktreePath(repo: Repo, relPath: string): Promise<WorktreeCheck> {
  if (!repo.worktreePath) return { ok: false, status: 404, message: 'Bare repository has no working tree' };
  const bad = rejectSegments(relPath);
  if (bad) return { ok: false, status: 400, message: bad };
  const rootAbs = resolve(repo.worktreePath);
  let rootReal = rootAbs;
  try { rootReal = await realpath(rootAbs); } catch { /* keep */ }
  const gitLexical = resolve(repo.gitDir);
  const gitReal = await realpathOrResolve(gitLexical);
  const insideGit = (p: string): boolean => isAtOrInside(p, gitLexical) || isAtOrInside(p, gitReal);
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
      const inside = targetReal !== '' && isAtOrInside(targetReal, rootReal);
      if (!inside) return { ok: false, status: 404, message: 'Symlink escapes the working tree' };
      if (insideGit(targetReal)) return { ok: false, status: 400, message: 'Path is inside the git directory' };
      if (isFinal) {
        return { ok: true, absPath: cur, isSymlink: true, linkTarget: target };
      }
      cur = targetReal;
    }
  }
  // Reject inside gitDir.
  if (insideGit(resolve(cur))) {
    return { ok: false, status: 400, message: 'Path is inside the git directory' };
  }
  // Final realpath containment (for non-symlink finals too).
  try {
    const finalReal = await realpath(cur);
    if (!isAtOrInside(finalReal, rootReal)) {
      return { ok: false, status: 404, message: 'Path escapes the working tree' };
    }
    if (insideGit(finalReal)) {
      return { ok: false, status: 400, message: 'Path is inside the git directory' };
    }
  } catch {
    return { ok: false, status: 404, message: 'Path does not exist on disk' };
  }
  return { ok: true, absPath: cur, isSymlink: false, linkTarget: null };
}

/**
 * Reads a regular file from disk, capped; returns null for non-regular.
 * Opens with O_NOFOLLOW|O_NONBLOCK and fstats the handle, so a symlink
 * swapped in after validation is rejected (ELOOP) instead of followed,
 * and special files (fifos/devices) are never opened/read. At most
 * maxBytes+1 bytes are read regardless of the on-disk size.
 */
export async function readWorktreeFile(absPath: string, maxBytes: number): Promise<{ bytes: Uint8Array; truncated: boolean; size: number } | null> {
  if (!Number.isFinite(maxBytes) || maxBytes < 0) return null;
  const limit = Math.floor(maxBytes);
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let handle;
  try {
    handle = await open(absPath, flags);
  } catch (err) {
    if (err instanceof Error && (err as NodeJS.ErrnoException).code === 'ELOOP') return null;
    throw err;
  }
  try {
    const st = await handle.stat();
    if (!st.isFile()) return null;
    const size = st.size;
    const buf = Buffer.alloc(limit + 1);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await handle.read(buf, offset, buf.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const truncated = offset > limit;
    return { bytes: buf.subarray(0, truncated ? limit : offset), truncated, size };
  } finally {
    await handle.close().catch(() => undefined);
  }
}
