/** Repo model helpers: targeting, fingerprint, path display. */
import { stat } from 'node:fs/promises';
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
  const value = fnv(`${head}\n${refs.text}\n${idxM}\n${fetchM}`);
  state.fingerprintMemo.set(repo.id, { at: now, value });
  return value;
}

/** True if a loose ref/object path exists. */
export async function pathExists(path: string): Promise<boolean> {
  try { await stat(path); return true; } catch { return false; }
}
