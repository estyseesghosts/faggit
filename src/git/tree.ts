/** Tree listings (committed and :worktree). */
import { lstat, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import type { Repo } from '../context';
import { runGit } from './exec';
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

/** Lists a tree at ref:path. */
export async function listTree(repo: Repo, ref: string, path: string): Promise<TreeEntry[]> {
  const spec = path ? `${ref}:${path}` : ref;
  const r = await runGit(targetOf(repo), ['ls-tree', '-z', '-l', spec]);
  if (!r.ok) return [];
  const entries = parseLsTree(r.text);
  return entries;
}

/** Lists all files recursively at ref (for finder/languages). */
export async function listAllFiles(repo: Repo, ref: string): Promise<TreeEntry[]> {
  const r = await runGit(targetOf(repo), ['ls-tree', '-r', '-z', '-l', ref]);
  if (!r.ok) return [];
  return parseLsTree(r.text);
}

/** Entry type/mode/oid at ref:path (single ls-tree). */
export async function treeEntryAt(repo: Repo, ref: string, path: string): Promise<TreeEntry | null> {
  const spec = `${ref}:${path}`;
  const r = await runGit(targetOf(repo), ['ls-tree', '-z', '-l', spec]);
  if (!r.ok) return null;
  const entries = parseLsTree(r.text);
  return entries[0] ?? null;
}

/** Names under a ref (short). */
export async function listTreeNames(repo: Repo, ref: string, path: string): Promise<string[]> {
  const entries = await listTree(repo, ref, path);
  return entries.map((e) => e.name);
}

/** Worktree listing: union of tracked, untracked (, ignored). */
export async function listWorktreeTree(
  repo: Repo, dirPath: string, includeIgnored: boolean,
): Promise<Array<TreeEntry & { state: string; deleted: boolean }>> {
  if (!repo.worktreePath) return [];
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
    const r = await runGit(targetOf(repo), specs[i]);
    if (r.ok) for (const p of r.text.split('\x00')) if (p) sets[i].add(p);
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
    const abs = join(repo.worktreePath as string, childPath);
    let size = -1; let mtime = 0; let type: TreeEntry['type'] = 'file'; let target = '';
    let deleted = false;
    try {
      const st = await lstat(abs);
      size = st.isFile() ? st.size : -1;
      mtime = st.mtimeMs;
      if (st.isDirectory()) type = 'dir';
      else if (st.isSymbolicLink()) { type = 'symlink'; try { target = await readlink(abs); } catch { target = ''; } }
      if (st.isFile() && (st.mode & 0o111) !== 0) type = 'exec';
    } catch {
      deleted = true;
      type = isDirEntry ? 'dir' : 'file';
    }
    void mtime;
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
