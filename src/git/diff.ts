/** Diff parsing into structured hunks. */
import type { Repo } from '../context';
import { runGit } from './exec';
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
      if (!p && toks[i + 1]) p = toks[i + 1];
      out.push({ added: m[1] === '-' ? -1 : Number(m[1]), deleted: m[2] === '-' ? -1 : Number(m[2]), path: p });
      i++;
    } else i++;
  }
  return out;
}

interface DiffOpts { maxDiffBytes: number; whitespace?: boolean; maxFiles?: number; }

/** Builds DiffFile list from raw+numstat+per-file patches. */
async function buildFiles(
  repo: Repo,
  rawText: string,
  patchFor: (oldPath: string, newPath: string) => Promise<string>,
  opts: DiffOpts,
): Promise<DiffFile[]> {
  const raws = parseRawZ(rawText);
  const files: DiffFile[] = [];
  const maxFiles = opts.maxFiles ?? 300;
  for (const r of raws.slice(0, maxFiles)) {
    const oldPath = r.paths[0] ?? '';
    const newPath = r.paths[r.paths.length - 1] ?? oldPath;
    const patch = await patchFor(oldPath, newPath);
    const binary = patch.includes('Binary files') || patch.includes('GIT binary patch');
    const hunks = binary ? [] : parsePatch(patch);
    let added = 0; let deleted = 0;
    for (const h of hunks) for (const l of h.lines) { if (l.kind === 'add') added++; if (l.kind === 'del') deleted++; }
    const truncated = patch.length > opts.maxDiffBytes;
    files.push({
      status: r.status, oldPath, newPath, oldMode: r.oldMode, newMode: r.newMode,
      oldSha: r.oldSha, newSha: r.newSha, similarity: r.similarity,
      added, deleted, binary, patch: truncated ? patch.slice(0, opts.maxDiffBytes) : patch, hunks, truncated,
    });
  }
  return files;
}

/** Diff between two revs (commit vs parent, or range endpoints) via diff-tree. */
export async function diffTree(repo: Repo, from: string, to: string, opts: DiffOpts): Promise<DiffFile[]> {
  const wflag = opts.whitespace ? ['-w'] : [];
  const raw = await runGit(targetOf(repo), ['diff-tree', '-r', '-M', '-C', '--raw', '-z', ...wflag, from, to]);
  if (!raw.ok) return [];
  return buildFiles(repo, raw.text, async (oldPath) => {
    const pathArg = oldPath || '';
    const r = await runGit(targetOf(repo), ['diff', '--no-ext-diff', '--no-textconv', '-p', ...wflag, from, to, '--', pathArg], { maxBytes: 8 * 1024 * 1024 });
    return r.ok ? r.text : '';
  }, opts);
}

/** Diff for a single commit vs first parent (or via diff-tree root handling). */
export async function diffCommit(repo: Repo, sha: string, opts: DiffOpts & { parent?: string | null }): Promise<DiffFile[]> {
  // parent === null means a root commit (diff against the empty tree);
  // only an absent (undefined) option defaults to the first-parent rev.
  const parent = opts.parent === undefined ? `${sha}^` : opts.parent;
  const wflag = opts.whitespace ? ['-w'] : [];
  const rawArgs = ['diff-tree', '-r', '-M', '-C', '--raw', '-z', ...wflag];
  // Root commit: diff-tree with --root.
  const isRootRange = parent === null;
  if (isRootRange) rawArgs.push('--root', sha);
  else rawArgs.push(parent, sha);
  const raw = await runGit(targetOf(repo), rawArgs);
  if (!raw.ok) return [];
  return buildFiles(repo, raw.text, async (oldPath) => {
    const args = ['diff', '-p', ...wflag];
    if (!isRootRange) args.push(parent, sha); else args.push('4b825dc642cb6eb9a060e54bf8d69288fbee4904', sha);
    args.push('--', oldPath);
    const r = await runGit(targetOf(repo), args, { maxBytes: 8 * 1024 * 1024 });
    return r.ok ? r.text : '';
  }, opts);
}

/** Working tree diffs: staged (--cached) or unstaged (vs HEAD/worktree). */
export async function diffWorktree(repo: Repo, staged: boolean, opts: DiffOpts): Promise<DiffFile[]> {
  const wflag = opts.whitespace ? ['-w'] : [];
  const rawArgs = ['diff', '--raw', '-z', '-M', '-C', ...wflag];
  if (staged) rawArgs.push('--cached', 'HEAD');
  const raw = await runGit(targetOf(repo), rawArgs);
  if (!raw.ok) return [];
  return buildFiles(repo, raw.text, async (oldPath, newPath) => {
    const args = ['diff', '-p', ...wflag];
    if (staged) args.push('--cached', 'HEAD');
    args.push('--', staged ? newPath || oldPath : newPath || oldPath);
    const r = await runGit(targetOf(repo), args, { maxBytes: 8 * 1024 * 1024 });
    return r.ok ? r.text : '';
  }, opts);
}

/** Combined (--cc) patch text for merge commits. */
export async function combinedPatch(repo: Repo, sha: string): Promise<string> {
  const r = await runGit(targetOf(repo), ['diff-tree', '-p', '--cc', sha], { maxBytes: 8 * 1024 * 1024 });
  return r.ok ? r.text : '';
}
