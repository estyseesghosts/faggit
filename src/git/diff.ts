/** Diff parsing into structured hunks. */
import type { Repo } from '../context';
import { assertSafeRev, runGit } from './exec';
import { targetOf } from './repo';

/** One diff line. */
export interface DiffLine { kind: 'context' | 'add' | 'del'; text: string; oldNo: number; newNo: number; }

/** A hunk. */
export interface DiffHunk { header: string; context: string; lines: DiffLine[]; }

/** A changed file. */
export interface DiffFile {
  status: string;
  oldPath: string;
  newPath: string;
  oldMode: string;
  newMode: string;
  oldSha: string;
  newSha: string;
  similarity: number;
  added: number;
  deleted: number;
  binary: boolean;
  patch: string;
  hunks: DiffHunk[];
  truncated: boolean;
}

/** Parses unified patch text into hunks. */
export function parsePatch(patch: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  const lines = patch.split('\n');
  let cur: DiffHunk | null = null;
  let oldNo = 0; let newNo = 0;
  for (const line of lines) {
    const hm = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (hm) {
      if (cur) hunks.push(cur);
      oldNo = Number(hm[1]); newNo = Number(hm[2]);
      cur = { header: line, context: hm[3] ?? '', lines: [] };
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('\\')) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) {
      cur.lines.push({ kind: 'add', text: line.slice(1), oldNo: 0, newNo: newNo++ });
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      cur.lines.push({ kind: 'del', text: line.slice(1), oldNo: oldNo++, newNo: 0 });
    } else if (line.startsWith(' ')) {
      cur.lines.push({ kind: 'context', text: line.slice(1), oldNo: oldNo++, newNo: newNo++ });
    }
  }
  if (cur) hunks.push(cur);
  return hunks;
}

/** Parses diff-tree --raw -z output records. */
export function parseRawZ(text: string): Array<{ status: string; oldMode: string; newMode: string; oldSha: string; newSha: string; similarity: number; paths: string[] }> {
  const toks = text.split('\x00').filter((t) => t.length > 0 || false);
  const out: Array<{ status: string; oldMode: string; newMode: string; oldSha: string; newSha: string; similarity: number; paths: string[] }> = [];
  let i = 0;
  while (i < toks.length) {
    const head = toks[i];
    const m = /^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])(\d*)$/.exec(head.trim());
    if (!m) { i++; continue; }
    const status = m[5];
    const paths: string[] = [];
    if (status === 'R' || status === 'C') {
      if (toks[i + 1]) paths.push(toks[i + 1].replace(/^\n/, ''));
      if (toks[i + 2]) paths.push(toks[i + 2].replace(/^\n/, ''));
      i += 3;
    } else {
      if (toks[i + 1]) paths.push(toks[i + 1].replace(/^\n/, ''));
      i += 2;
    }
    out.push({ status, oldMode: m[1], newMode: m[2], oldSha: m[3], newSha: m[4], similarity: Number(m[6] ?? 0), paths });
  }
  return out;
}

/** Parses numstat -z output aligning with raw order when present. */
export function parseNumstatZ(text: string): Array<{ added: number; deleted: number; path: string }> {
  const out: Array<{ added: number; deleted: number; path: string }> = [];
  const toks = text.split('\x00');
  let i = 0;
  while (i < toks.length) {
    const tok = toks[i].replace(/^\n/, '');
    if (!tok) { i++; continue; }
    const m = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(tok);
    if (m) {
      let p = m[3];
      let consumed = 1;
      if (!p) {
        // Rename/copy in -z numstat: "added<TAB>deleted<TAB>\0<old>\0<new>\0"
        // with an empty path field followed by two path tokens.
        p = toks[i + 2] ?? toks[i + 1] ?? '';
        consumed = 3;
      }
      out.push({ added: m[1] === '-' ? -1 : Number(m[1]), deleted: m[2] === '-' ? -1 : Number(m[2]), path: p });
      i += consumed;
    } else i++;
  }
  return out;
}

interface DiffOpts { maxDiffBytes: number; whitespace?: boolean; maxFiles?: number; }

/** Builds DiffFile list from raw+numstat+per-file patches. */
async function buildFiles(
  repo: Repo,
  rawText: string,
  patchFor: (oldPath: string, newPath: string) => Promise<{ text: string; truncated: boolean }>,
  opts: DiffOpts,
  numstatText?: string,
): Promise<DiffFile[]> {
  void repo;
  const raws = parseRawZ(rawText);
  const maxFiles = opts.maxFiles ?? 300;
  // Numstat rows align with raw rows by index (same diff spec, same order).
  // Binary files report -1/-1 there; that sentinel is propagated so a binary
  // file is distinguishable from a 0/0 mode-only change (renderers clamp
  // with Math.max(0, ...)).
  const stats = numstatText ? parseNumstatZ(numstatText) : [];
  const selected = raws.slice(0, maxFiles);
  // Patch fetches run concurrently; the exec semaphore bounds how many git
  // processes actually run at once. Promise.all preserves raw order.
  return Promise.all(selected.map(async (r, idx) => {
    const oldPath = r.paths[0] ?? '';
    const newPath = r.paths[r.paths.length - 1] ?? oldPath;
    const fetched = await patchFor(oldPath, newPath);
    const patch = fetched.text;
    const stat = stats[idx];
    const binary = patch.includes('Binary files') || patch.includes('GIT binary patch') || stat?.added === -1;
    const hunks = binary ? [] : parsePatch(patch);
    let hunkAdded = 0; let hunkDeleted = 0;
    for (const h of hunks) for (const l of h.lines) { if (l.kind === 'add') hunkAdded++; if (l.kind === 'del') hunkDeleted++; }
    const added = stat ? stat.added : hunkAdded;
    const deleted = stat ? stat.deleted : hunkDeleted;
    const truncated = fetched.truncated || patch.length > opts.maxDiffBytes;
    return {
      status: r.status, oldPath, newPath, oldMode: r.oldMode, newMode: r.newMode,
      oldSha: r.oldSha, newSha: r.newSha, similarity: r.similarity,
      added, deleted, binary, patch: truncated ? patch.slice(0, opts.maxDiffBytes) : patch, hunks, truncated,
    };
  }));
}

/** Pathspecs for a per-file patch: both paths for a rename (verified: old
 * path alone yields a deletion patch, new path alone an addition, both
 * together the rename patch), otherwise the single path. */
function patchPaths(oldPath: string, newPath: string): string[] {
  if (oldPath && newPath && oldPath !== newPath) return [oldPath, newPath];
  return [newPath || oldPath];
}

/** assertSafeRev as a value-or-null for diff entry points. */
function safeRev(rev: string): string | null {
  try {
    return assertSafeRev(rev);
  } catch {
    return null;
  }
}

/** Empty-tree object id for root-commit diffs, by hash length. */
function emptyTreeFor(sha: string): string {
  return sha.length === 64
    ? '473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813'
    : '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
}

/** Diff between two revs (commit vs parent, or range endpoints) via diff-tree. */
export async function diffTree(repo: Repo, from: string, to: string, opts: DiffOpts): Promise<DiffFile[]> {
  const safeFrom = safeRev(from);
  const safeTo = safeRev(to);
  if (!safeFrom || !safeTo) return [];
  const wflag = opts.whitespace ? ['-w'] : [];
  const [raw, numstat] = await Promise.all([
    runGit(targetOf(repo), ['diff-tree', '-r', '-M', '-C', '--raw', '-z', ...wflag, '--end-of-options', safeFrom, safeTo]),
    runGit(targetOf(repo), ['diff', '--numstat', '-z', '-M', '-C', ...wflag, '--end-of-options', safeFrom, safeTo]),
  ]);
  if (!raw.ok) return [];
  return buildFiles(repo, raw.text, async (oldPath, newPath) => {
    const r = await runGit(targetOf(repo), ['diff', '--no-ext-diff', '--no-textconv', '-p', '-M', '-C', ...wflag, '--end-of-options', safeFrom, safeTo, '--', ...patchPaths(oldPath, newPath)], { maxBytes: 8 * 1024 * 1024 });
    return { text: r.ok || r.truncated || r.timedOut ? r.text : '', truncated: r.truncated || r.timedOut };
  }, opts, numstat.ok ? numstat.text : undefined);
}

/** Diff for a single commit vs first parent (or via diff-tree root handling). */
export async function diffCommit(repo: Repo, sha: string, opts: DiffOpts & { parent?: string | null }): Promise<DiffFile[]> {
  // parent === null means a root commit (diff against the empty tree);
  // only an absent (undefined) option defaults to the first-parent rev.
  const safeSha = safeRev(sha);
  if (!safeSha) return [];
  const parent = opts.parent === undefined ? `${safeSha}^` : opts.parent;
  const wflag = opts.whitespace ? ['-w'] : [];
  const isRootRange = parent === null;
  const safeParent = isRootRange ? null : safeRev(parent);
  if (!isRootRange && !safeParent) return [];
  const patchParent = isRootRange ? emptyTreeFor(safeSha) : (safeParent as string);
  const rawArgs = ['diff-tree', '-r', '-M', '-C', '--raw', '-z', ...wflag];
  // Root commit: diff-tree with --root.
  if (isRootRange) rawArgs.push('--root', '--end-of-options', safeSha);
  else rawArgs.push('--end-of-options', safeParent as string, safeSha);
  const [raw, numstat] = await Promise.all([
    runGit(targetOf(repo), rawArgs),
    runGit(targetOf(repo), ['diff', '--numstat', '-z', '-M', '-C', ...wflag, '--end-of-options', patchParent, safeSha]),
  ]);
  if (!raw.ok) return [];
  return buildFiles(repo, raw.text, async (oldPath, newPath) => {
    const r = await runGit(targetOf(repo), ['diff', '-p', '-M', '-C', ...wflag, '--end-of-options', patchParent, safeSha, '--', ...patchPaths(oldPath, newPath)], { maxBytes: 8 * 1024 * 1024 });
    return { text: r.ok || r.truncated || r.timedOut ? r.text : '', truncated: r.truncated || r.timedOut };
  }, opts, numstat.ok ? numstat.text : undefined);
}

/** Working tree diffs: staged (--cached) or unstaged (vs HEAD/worktree). */
export async function diffWorktree(repo: Repo, staged: boolean, opts: DiffOpts): Promise<DiffFile[]> {
  const wflag = opts.whitespace ? ['-w'] : [];
  const rawArgs = ['diff', '--raw', '-z', '-M', '-C', ...wflag];
  if (staged) rawArgs.push('--cached', '--end-of-options', 'HEAD');
  const numstatArgs = ['diff', '--numstat', '-z', '-M', '-C', ...wflag];
  if (staged) numstatArgs.push('--cached', '--end-of-options', 'HEAD');
  const [raw, numstat] = await Promise.all([
    runGit(targetOf(repo), rawArgs),
    runGit(targetOf(repo), numstatArgs),
  ]);
  if (!raw.ok) return [];
  return buildFiles(repo, raw.text, async (oldPath, newPath) => {
    const args = ['diff', '-p', '-M', '-C', ...wflag];
    if (staged) args.push('--cached', '--end-of-options', 'HEAD');
    args.push('--', ...patchPaths(oldPath, newPath));
    const r = await runGit(targetOf(repo), args, { maxBytes: 8 * 1024 * 1024 });
    return { text: r.ok || r.truncated || r.timedOut ? r.text : '', truncated: r.truncated || r.timedOut };
  }, opts, numstat.ok ? numstat.text : undefined);
}

/** Combined (--cc) patch text for merge commits. */
export async function combinedPatch(repo: Repo, sha: string): Promise<string> {
  const safeSha = safeRev(sha);
  if (!safeSha) return '';
  const r = await runGit(targetOf(repo), ['diff-tree', '-p', '--cc', '--end-of-options', safeSha], { maxBytes: 8 * 1024 * 1024 });
  return r.ok ? r.text : '';
}
