/** Parses `git worktree list --porcelain -z` output. */

/** One worktree row. */
export interface WorktreeRow {
  path: string;
  head: string;
  branch: string | null;
  detached: boolean;
  bare: boolean;
  locked: string | null;
  prunable: string | null;
}

function emptyRow(): WorktreeRow {
  return { path: '', head: '', branch: null, detached: false, bare: false, locked: null, prunable: null };
}

/**
 * Parses porcelain worktree output in either form:
 * - `-z` (used by callers): attributes are NUL-separated tokens and blocks
 *   are separated by an empty token. A worktree path may itself contain
 *   spaces or newlines, so tokens are treated as whole attributes and are
 *   never split on '\n'.
 * - plain: attributes are newline-separated lines, blocks separated by a
 *   blank line.
 */
export function parseWorktreeList(text: string): WorktreeRow[] {
  const out: WorktreeRow[] = [];
  let cur: WorktreeRow = emptyRow();
  let started = false;
  const flush = (): void => {
    if (started && cur.path) out.push(cur);
    cur = emptyRow();
    started = false;
  };
  const applyLine = (rawLine: string): void => {
    // A single trailing '\r' can only be CRLF framing in newline mode; in
    // -z mode a '\r' at the very end of a path token is kept by only
    // stripping it from the keyword fields below via trim().
    const line = rawLine.replace(/^\n+/, '');
    if (!line) return;
    if (line.startsWith('worktree ')) {
      flush();
      cur.path = line.slice(9).replace(/\r$/, '');
      started = true;
    } else if (line.startsWith('HEAD ')) {
      cur.head = line.slice(5).trim();
      started = true;
    } else if (line.startsWith('branch ')) {
      cur.branch = line.slice(7).trim();
      started = true;
    } else if (line === 'detached' || line.startsWith('detached')) {
      cur.detached = true;
      started = true;
    } else if (line === 'bare' || line.startsWith('bare')) {
      cur.bare = true;
      started = true;
    } else if (line.startsWith('locked')) {
      cur.locked = line.slice(6).trim();
      started = true;
    } else if (line.startsWith('prunable')) {
      cur.prunable = line.slice(8).trim();
      started = true;
    }
  };
  if (text.includes('\x00')) {
    for (const tok of text.split('\x00')) {
      if (!tok) {
        flush();
        continue;
      }
      applyLine(tok);
    }
  } else {
    for (const line of text.split('\n')) {
      if (!line.trim()) {
        flush();
        continue;
      }
      applyLine(line);
    }
  }
  flush();
  return out.filter((w) => w.path);
}
