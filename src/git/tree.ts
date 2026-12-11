/** Tree listings (committed and :worktree). */
import { lstat, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { Repo } from '../context';
import { assertSafeRev, runGit } from './exec';
import { targetOf } from './repo';
import { validateWorktreePath } from '../fs/worktree';

/** A tree entry. */
export interface TreeEntry {
  name: string;
  path: string;
  type: 'dir' | 'file' | 'exec' | 'symlink' | 'submodule';
  mode: string;
  oid: string;
  size: number;
  target: string;
}

/** Parses ls-tree -z -l output. */
export function parseLsTree(text: string): TreeEntry[] {
  const out: TreeEntry[] = [];
  for (const rec of text.split('\x00')) {
    if (!rec.trim()) continue;
    const m = /^(\d+) (\w+) ([0-9a-f]+) +(-|\d+)\t(.+)$/s.exec(rec);
    if (!m) continue;
    const mode = m[1]; const typ = m[2]; const oid = m[3];
    const size = m[4] === '-' ? -1 : Number(m[4]);
    const fullPath = m[5];
    const name = fullPath.split('/').pop() ?? fullPath;
    let type: TreeEntry['type'] = 'file';
    if (typ === 'tree') type = 'dir';
    else if (typ === 'commit') type = 'submodule';
    else if (mode === '120000') type = 'symlink';
    else if (mode === '100755') type = 'exec';
    out.push({ name, path: fullPath, type, mode, oid, size, target: '' });
  }
  return out;
}

/** Validates a caller-supplied rev, returning null when it is unsafe. */
function safeRev(ref: string): string | null {
  try {
    return assertSafeRev(ref);
  } catch {
    return null;
  }
}

/** Lists a tree at ref:path. */
export async function listTree(repo: Repo, ref: string, path: string): Promise<TreeEntry[]> {
  const safeRef = safeRev(ref);
  if (safeRef === null) return [];
  const spec = path ? `${safeRef}:${path}` : safeRef;
  const r = await runGit(targetOf(repo), ['ls-tree', '-z', '-l', '--end-of-options', spec]);
  if (!r.ok) return [];
  return parseLsTree(r.text);
}

/** Lists all files recursively at ref (for finder/languages). */
export async function listAllFiles(repo: Repo, ref: string): Promise<TreeEntry[]> {
  const safeRef = safeRev(ref);
  if (safeRef === null) return [];
  const r = await runGit(targetOf(repo), ['ls-tree', '-r', '-z', '-l', '--end-of-options', safeRef]);
  if (!r.ok) return [];
  return parseLsTree(r.text);
}

/** Entry type/mode/oid at ref:path (single ls-tree). */
export async function treeEntryAt(repo: Repo, ref: string, path: string): Promise<TreeEntry | null> {
  const safeRef = safeRev(ref);
  if (safeRef === null) return null;
  // Pass path separately rather than as `ref:path`: ls-tree on `ref:<file>`
  // fails ("not a tree object") and on `ref:<dir>` lists the dir's first
  // child instead of the dir entry itself.
  const r = await runGit(targetOf(repo), ['ls-tree', '-z', '-l', '--end-of-options', safeRef, path]);
  if (!r.ok) return null;
  const entries = parseLsTree(r.text);
  return entries[0] ?? null;
}

/** Worktree listing: union of tracked, untracked (, ignored). */
export async function listWorktreeTree(
  repo: Repo, dirPath: string, includeIgnored: boolean,
): Promise<Array<TreeEntry & { state: string; deleted: boolean }>> {
  const worktreePath = repo.worktreePath;
  if (!worktreePath) return [];
  const specs: string[][] = [
    ['ls-files', '-z', '--cached', '--', dirPath || '.'],
    ['ls-files', '-z', '--others', '--exclude-standard', '--', dirPath || '.'],
  ];
  if (includeIgnored) specs.push(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory', '--', dirPath || '.']);
  const tracked = new Set<string>();
  const untracked = new Set<string>();
  const ignored = new Set<string>();
  const sets = [tracked, untracked, ignored];
  for (let i = 0; i < specs.length; i++) {
    const specArgs = specs[i];
    const set = sets[i];
    if (!specArgs || !set) continue;
    const r = await runGit(targetOf(repo), specArgs);
    if (r.ok) for (const p of r.text.split('\x00')) if (p) set.add(p);
  }
  const children = new Map<string, TreeEntry & { state: string; deleted: boolean }>();
  const prefix = dirPath ? `${dirPath.replace(/\/$/, '')}/` : '';
  const addPath = async (full: string, state: string): Promise<void> => {
    if (prefix && !full.startsWith(prefix) && full !== dirPath) return;
    const rel = prefix ? full.slice(prefix.length) : full;
    if (!rel) return;
    const first = rel.split('/')[0];
    const childPath = prefix ? `${prefix}${first}` : first;
    const isDirEntry = rel.includes('/');
    if (children.has(childPath)) return;
    const abs = join(worktreePath, childPath);
    let size = -1; let type: TreeEntry['type'] = 'file'; let target = '';
    let deleted = false;
    try {
      const st = await lstat(abs);
      size = st.isFile() ? st.size : -1;
      if (st.isDirectory()) type = 'dir';
      else if (st.isSymbolicLink()) { type = 'symlink'; try { target = await readlink(abs); } catch { target = ''; } }
      if (st.isFile() && (st.mode & 0o111) !== 0) type = 'exec';
    } catch {
      deleted = true;
      type = isDirEntry ? 'dir' : 'file';
    }
    children.set(childPath, {
      name: first, path: childPath, type, mode: '', oid: '', size, target,
      state: deleted ? 'deleted' : state, deleted,
    });
  };
  for (const p of tracked) await addPath(p, 'tracked');
  for (const p of untracked) await addPath(p, 'untracked');
  for (const p of ignored) await addPath(p, 'ignored');
  const out = [...children.values()];
  out.sort((a, b) => {
    const ad = a.type === 'dir' ? 0 : 1; const bd = b.type === 'dir' ? 0 : 1;
    if (ad !== bd) return ad - bd;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });
  return out;
}

/** Validates a :worktree path (delegates containment to fs/worktree). */
export { validateWorktreePath };
