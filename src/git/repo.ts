/** Repo model helpers: targeting, fingerprint, path display. */
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { AppState, Repo } from '../context';
import { runGit, type GitTarget } from './exec';

/** Returns git targeting for a repo. */
export function targetOf(repo: Repo): GitTarget {
  return { gitDir: repo.gitDir, workTree: repo.isBare ? null : repo.worktreePath };
}

/** Shortens $HOME to ~ for display. */
export function shortenHome(abs: string): string {
  const home = process.env.HOME ?? '';
  if (home && (abs === home || abs.startsWith(home + '/'))) return '~' + abs.slice(home.length);
  return abs;
}

/** Escapes a repo id for URLs (segments separated by /). */
export function escapeRepoId(id: string): string {
  return id.split('/').map((s) => (s === '-' ? '%2D' : encodeURIComponent(s))).join('/');
}

/** MD5-ish stable hash (FNV) for fingerprints. */
function fnv(text: string): string {
  let h1 = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h1 ^= text.charCodeAt(i); h1 = Math.imul(h1, 0x01000193) >>> 0; }
  return h1.toString(16);
}

async function mtimeOf(path: string): Promise<number> {
  try { return (await stat(path)).mtimeMs; } catch { return 0; }
}

/**
 * Current jj operation head(s) for cache invalidation. The heads path is a
 * file in some layouts and a directory of operation-id files in the simple
 * op-heads store; both contribute their contents (missing contributes '').
 */
async function jjOpHeads(repo: Repo): Promise<string> {
  if (!repo.jj) return '';
  const headsPath = join(repo.jj.repoDir, 'op_heads', 'heads');
  try {
    const st = await stat(headsPath);
    if (st.isDirectory()) {
      const entries = await readdir(headsPath);
      entries.sort();
      return entries.join(',');
    }
    try { return await Bun.file(headsPath).text(); } catch { return ''; }
  } catch { return ''; }
}

/** Fingerprint = hash of HEAD, refs, index mtime, FETCH_HEAD mtime (memoized 2s). */
export async function fingerprint(state: AppState, repo: Repo): Promise<string> {
  const memo = state.fingerprintMemo.get(repo.id);
  const now = Date.now();
  if (memo && now - memo.at < 2000) return memo.value;
  let head = '';
  try { head = await Bun.file(`${repo.gitDir}/HEAD`).text(); } catch { head = ''; }
  const refs = await runGit(targetOf(repo), ['for-each-ref', '--format=%(objectname)%(refname)']);
  // Linked worktrees keep their index in gitDir/index (per-worktree), not
  // commonDir/index (the main worktree's), so staging there must bust it.
  const idxM = await mtimeOf(`${repo.gitDir}/index`);
  const fetchM = await mtimeOf(`${repo.gitDir}/FETCH_HEAD`);
  let base = `${head}\n${refs.text}\n${idxM}\n${fetchM}`;
  if (repo.jj) {
    // jj-only changes (describe/rebase/new) may leave HEAD/refs untouched,
    // so also hash the operation head and the working-copy checkout state.
    const opHeads = await jjOpHeads(repo);
    const wcM = await mtimeOf(join(repo.jj.root, '.jj', 'working_copy', 'checkout'));
    base = `${base}\n${opHeads}\n${wcM}`;
  }
  const value = fnv(base);
  state.fingerprintMemo.set(repo.id, { at: now, value });
  return value;
}

/** True if a loose ref/object path exists. */
export async function pathExists(path: string): Promise<boolean> {
  try { await stat(path); return true; } catch { return false; }
}
