/** Local state: stashes, worktrees, reflog, submodules. */
import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { Repo } from '../context';
import { assertSafeRev, runGit } from './exec';
import { targetOf } from './repo';
import { parseWorktreeList, type WorktreeRow } from './worktreeList';
import { parseDelimitedRecords } from './log';
import { listAllFiles } from './tree';
import { decodeText, readBlobAt } from './blob';

/** Stash entry. */
export interface StashEntry {
  n: number;
  sha: string;
  selector: string;
  message: string;
  date: number;
  /** Full reflog selector (%gD, e.g. refs/stash@{0}); formerly mislabelled `branch`. */
  reflogSelector: string;
  /** @deprecated Alias of reflogSelector, kept for existing render callers. */
  branch: string;
  parents: string[];
}

/** Parses stash log -g output (format with %gd etc). */
export function parseStashLog(text: string): StashEntry[] {
  const out: StashEntry[] = [];
  for (const f of parseDelimitedRecords(text)) {
    const selector = f[2] ?? '';
    const m = /stash@\{(\d+)\}/.exec(selector);
    const date = Number(f[4] ?? 0);
    const reflogSelector = f[5] ?? '';
    out.push({
      sha: f[0] ?? '', parents: (f[1] ?? '').split(/\s+/).filter(Boolean),
      selector, message: f[3] ?? '', date: Number.isFinite(date) ? date : 0,
      reflogSelector, branch: reflogSelector,
      n: m ? Number(m[1]) : out.length,
    });
  }
  return out;
}

/** Lists stashes via log -g refs/stash. */
export async function listStashes(repo: Repo): Promise<StashEntry[]> {
  if (repo.isBare) return [];
  const fmt = '%H%x1f%P%x1f%gd%x1f%gs%x1f%ct%x1f%gD%x1e';
  const r = await runGit(targetOf(repo), ['log', '-g', `--format=${fmt}`, '--end-of-options', 'refs/stash']);
  if (!r.ok) return [];
  // log -g order is newest first; stash@{0} is newest. %gd already gives selector.
  return parseStashLog(r.text);
}

/** Worktree list. */
export async function worktreeList(repo: Repo): Promise<WorktreeRow[]> {
  const r = await runGit(targetOf(repo), ['worktree', 'list', '--porcelain', '-z']);
  if (!r.ok) return [];
  return parseWorktreeList(r.text);
}

/** Reflog entry. */
export interface ReflogEntry { sha: string; selector: string; action: string; date: number; }

/** Parses reflog log -g output. */
export function parseReflog(text: string): ReflogEntry[] {
  const out: ReflogEntry[] = [];
  for (const f of parseDelimitedRecords(text)) {
    const date = Number(f[3] ?? 0);
    out.push({ sha: f[0] ?? '', selector: f[1] ?? '', action: f[2] ?? '', date: Number.isFinite(date) ? date : 0 });
  }
  return out;
}

/** Reflog for a ref (default HEAD). */
export async function reflog(repo: Repo, ref: string, limit = 100): Promise<ReflogEntry[]> {
  let safeRef: string;
  try {
    safeRef = assertSafeRev(ref);
  } catch {
    return [];
  }
  const count = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 100;
  const fmt = '%H%x1f%gD%x1f%gs%x1f%ct%x1e';
  const r = await runGit(targetOf(repo), ['log', '-g', `--format=${fmt}`, `--max-count=${count}`, '--end-of-options', safeRef]);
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

async function readTextOrEmpty(path: string): Promise<string> {
  try { return await readFile(path, 'utf8'); } catch { return ''; }
}

/** Resolves ref to a sha via loose ref files, then packed-refs, in gitDir/commonDir. */
async function resolveRefToSha(gitDir: string, commonDir: string, ref: string): Promise<string | null> {
  const dirs = gitDir === commonDir ? [gitDir] : [gitDir, commonDir];
  for (const dir of dirs) {
    const loose = (await readTextOrEmpty(join(dir, ref))).trim();
    if (/^[0-9a-f]{40,64}$/.test(loose)) return loose;
  }
  for (const dir of dirs) {
    const packed = await readTextOrEmpty(join(dir, 'packed-refs'));
    for (const line of packed.split('\n')) {
      const m = /^([0-9a-f]{40,64})[ \t]+(\S+)\s*$/.exec(line.trim());
      if (m && m[2] === ref) return m[1];
    }
  }
  return null;
}

/**
 * HEAD sha of a (sub)worktree on disk, or null when not initialized.
 * An initialized submodule's `.git` is a *file* (`gitdir: ...` pointing at
 * `.git/modules/<name>`), so HEAD lives in that gitdir — not under the
 * submodule path — and `ref:` heads resolve via loose/packed refs there
 * (honouring a `commondir` file when present).
 */
async function worktreeHeadSha(worktreeDir: string): Promise<string | null> {
  const dotGit = join(worktreeDir, '.git');
  let gitDir: string | null = null;
  try {
    const st = await stat(dotGit);
    if (st.isDirectory()) {
      gitDir = dotGit;
    } else if (st.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(await readTextOrEmpty(dotGit));
      if (m) {
        const gd = (m[1] ?? '').trim();
        if (gd) gitDir = gd.startsWith('/') ? gd : resolve(worktreeDir, gd);
      }
    }
  } catch {
    return null;
  }
  if (!gitDir) return null;
  let commonDir = gitDir;
  const commonText = (await readTextOrEmpty(join(gitDir, 'commondir'))).trim();
  if (commonText) commonDir = commonText.startsWith('/') ? commonText : resolve(gitDir, commonText);
  const head = (await readTextOrEmpty(join(gitDir, 'HEAD'))).trim();
  if (!head) return null;
  if (/^[0-9a-f]{40,64}$/.test(head)) return head;
  if (head.startsWith('ref:')) {
    const ref = head.slice(4).trim();
    return ref ? resolveRefToSha(gitDir, commonDir, ref) : null;
  }
  return null;
}

/** Lists submodules (gitlinks in tree + .gitmodules). */
export async function listSubmodules(repo: Repo, ref: string): Promise<SubmoduleInfo[]> {
  const files = await listAllFiles(repo, ref);
  const gitlinks = files.filter((f) => f.type === 'submodule');
  const modsBlob = await readBlobAt(repo, ref, '.gitmodules');
  const modsText = modsBlob ? decodeText(modsBlob).text : '';
  const byPath = new Map<string, { name: string; url: string }>();
  let cur: { name: string; url: string; path: string } | null = null;
  const entries: Array<{ name: string; url: string; path: string }> = [];
  for (const line of modsText.split('\n')) {
    const sm = /\[submodule "([^"]+)"\]/.exec(line);
    if (sm) {
      cur = { name: sm[1] ?? '', url: '', path: '' };
      entries.push(cur);
      continue;
    }
    if (!cur) continue;
    const pm = /^\s*path\s*=\s*(.+)/.exec(line);
    if (pm) cur.path = (pm[1] ?? '').trim();
    const um = /^\s*url\s*=\s*(.+)/.exec(line);
    if (um) cur.url = (um[1] ?? '').trim();
  }
  for (const e of entries) {
    if (e.path) byPath.set(e.path, { name: e.name, url: e.url });
  }
  const out: SubmoduleInfo[] = [];
  for (const g of gitlinks) {
    const meta = byPath.get(g.path);
    const headSha = repo.worktreePath ? await worktreeHeadSha(join(repo.worktreePath, g.path)) : null;
    const state: SubmoduleInfo['state'] = headSha ? (headSha === g.oid ? 'in sync' : 'differs') : 'not initialized';
    out.push({ name: meta?.name ?? g.path, path: g.path, url: meta?.url ?? '', recordedSha: g.oid, headSha, state });
  }
  return out;
}
