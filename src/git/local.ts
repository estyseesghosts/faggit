/** Local state: stashes, worktrees, reflog, submodules. */
import type { Repo } from '../context';
import { runGit } from './exec';
import { targetOf } from './repo';
import { parseWorktreeList, type WorktreeRow } from './worktreeList';
import { join } from 'node:path';

/** Stash entry. */
export interface StashEntry {
  n: number;
  sha: string;
  selector: string;
  message: string;
  date: number;
  branch: string;
  parents: string[];
}

/** Parses stash log -g output (format with %gd etc). */
export function parseStashLog(text: string): StashEntry[] {
  const out: StashEntry[] = [];
  for (const rec of text.split('\x1e')) {
    const t = rec.replace(/^\n/, '');
    if (!t.trim()) continue;
    const f = t.split('\x1f');
    const selector = f[2] ?? '';
    const m = /stash@\{(\d+)\}/.exec(selector);
    out.push({
      sha: f[0] ?? '', parents: (f[1] ?? '').split(/\s+/).filter(Boolean),
      selector, message: f[3] ?? '', date: Number(f[4] ?? 0), branch: f[5] ?? '',
      n: m ? Number(m[1]) : out.length,
    });
  }
  return out;
}

/** Lists stashes via log -g refs/stash. */
export async function listStashes(repo: Repo): Promise<StashEntry[]> {
  if (repo.isBare) return [];
  const fmt = '%H%x1f%P%x1f%gd%x1f%gs%x1f%ct%x1f%gD%x1e';
  const r = await runGit(targetOf(repo), ['log', '-g', `--format=${fmt}`, 'refs/stash']);
  if (!r.ok) return [];
  const rows = parseStashLog(r.text);
  // log -g order is newest first; stash@{0} is newest. %gd already gives selector.
  return rows;
}

/** Worktree list. */
export async function worktreeList(repo: Repo): Promise<WorktreeRow[]> {
  if (repo.isBare) {
    // Bare repos still can list? spec bare marker row; run anyway.
    const r = await runGit(targetOf(repo), ['worktree', 'list', '--porcelain', '-z']);
    return r.ok ? parseWorktreeList(r.text) : [];
  }
  const r = await runGit(targetOf(repo), ['worktree', 'list', '--porcelain', '-z']);
  if (!r.ok) return [];
  return parseWorktreeList(r.text);
}

/** Reflog entry. */
export interface ReflogEntry { sha: string; selector: string; action: string; date: number; }

/** Parses reflog log -g output. */
export function parseReflog(text: string): ReflogEntry[] {
  const out: ReflogEntry[] = [];
  for (const rec of text.split('\x1e')) {
    const t = rec.replace(/^\n/, '');
    if (!t.trim()) continue;
    const f = t.split('\x1f');
    out.push({ sha: f[0] ?? '', selector: f[1] ?? '', action: f[2] ?? '', date: Number(f[3] ?? 0) });
  }
  return out;
}

/** Reflog for a ref (default HEAD). */
export async function reflog(repo: Repo, ref: string, limit = 100): Promise<ReflogEntry[]> {
  const fmt = '%H%x1f%gD%x1f%gs%x1f%ct%x1e';
  const r = await runGit(targetOf(repo), ['log', '-g', `--format=${fmt}`, `--max-count=${limit}`, ref]);
  if (!r.ok) return [];
  return parseReflog(r.text);
}

/** Submodule info from .gitmodules at HEAD + ls-tree gitlinks. */
export interface SubmoduleInfo {
  name: string;
  path: string;
  url: string;
  recordedSha: string;
  headSha: string | null;
  state: 'in sync' | 'differs' | 'not initialized';
}

/** Lists submodules (gitlinks in tree + .gitmodules). */
export async function listSubmodules(repo: Repo, ref: string): Promise<SubmoduleInfo[]> {
  const { listAllFiles } = await import('./tree');
  const { readBlobAt, decodeText } = await import('./blob');
  const files = await listAllFiles(repo, ref);
  const gitlinks = files.filter((f) => f.type === 'submodule');
  const modsText = await (async () => {
    const b = await readBlobAt(repo, ref, '.gitmodules');
    return b ? decodeText(b).text : '';
  })();
  const byPath = new Map<string, { name: string; url: string }>();
  let curName = '';
  for (const line of modsText.split('\n')) {
    const sm = /\[submodule "([^"]+)"\]/.exec(line);
    if (sm) { curName = sm[1]; continue; }
    const pm = /^\s*path\s*=\s*(.+)/.exec(line);
    if (pm && curName) byPath.set(pm[1].trim(), { name: curName, url: '' });
    const um = /^\s*url\s*=\s*(.+)/.exec(line);
    if (um && curName) {
      for (const [, v] of byPath.entries()) if (v.name === curName) v.url = um[1].trim();
    }
  }
  const out: SubmoduleInfo[] = [];
  for (const g of gitlinks) {
    const meta = byPath.get(g.path);
    let headSha: string | null = null;
    let state: SubmoduleInfo['state'] = 'not initialized';
    if (repo.worktreePath) {
      const childGit = join(repo.worktreePath, g.path, '.git');
      try {
        const headFile = await Bun.file(childGit).text().catch(() => '');
        void headFile;
        const headPath = join(repo.worktreePath, g.path, '.git', 'HEAD');
        const ht = await Bun.file(headPath).text().catch(() => '');
        if (ht.trim()) {
          // resolve via child repo if discovered handled by caller; here read ref file best-effort
          headSha = ht.trim().startsWith('ref:') ? null : ht.trim();
        }
      } catch { /* ignore */ }
    }
    if (headSha) state = headSha === g.oid ? 'in sync' : 'differs';
    out.push({ name: meta?.name ?? g.path, path: g.path, url: meta?.url ?? '', recordedSha: g.oid, headSha, state });
  }
  return out;
}
