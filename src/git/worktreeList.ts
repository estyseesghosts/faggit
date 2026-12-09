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

/** Parses porcelain -z worktree list. */
export function parseWorktreeList(text: string): WorktreeRow[] {
  const out: WorktreeRow[] = [];
  let cur: WorktreeRow = { path: '', head: '', branch: null, detached: false, bare: false, locked: null, prunable: null };
  let started = false;
  const flush = (): void => { if (started && cur.path) out.push(cur); };
  const tokens = text.split('\x00');
  // porcelain -z: each block is NUL terminated; lines within separated by \n except last? Actually entries separated by blank line; with -z attribute lines are records? Handle both.
  const joined = text.replace(/\x00\n/g, '\x00').replace(/\x00\n\n/g, '\x00');
  void tokens;
  for (const rawBlock of joined.split('\x00')) {
    const block = rawBlock.replace(/^\n+/, '');
    if (!block.trim()) { flush(); cur = { path: '', head: '', branch: null, detached: false, bare: false, locked: null, prunable: null }; started = false; continue; }
    for (const line of block.split('\n')) {
      if (!line) continue;
      started = true;
      if (line.startsWith('worktree ')) { flush(); cur = { path: line.slice(9), head: '', branch: null, detached: false, bare: false, locked: null, prunable: null }; started = true; }
      else if (line.startsWith('HEAD ')) cur.head = line.slice(5).trim();
      else if (line.startsWith('branch ')) cur.branch = line.slice(7).trim();
      else if (line.startsWith('detached')) cur.detached = true;
      else if (line.startsWith('bare')) cur.bare = true;
      else if (line.startsWith('locked')) cur.locked = line.slice(6).trim();
      else if (line.startsWith('prunable')) cur.prunable = line.slice(8).trim();
    }
  }
  flush();
  return out.filter((w) => w.path);
}
