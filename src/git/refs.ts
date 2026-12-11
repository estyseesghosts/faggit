/** Ref listing, resolution, default branch, ahead/behind. */
import { join } from 'node:path';
import type { Repo } from '../context';
import { assertSafeRev, runGit } from './exec';
import { targetOf, pathExists } from './repo';

/** A single ref row. */
export interface RefInfo {
  fullRef: string;
  short: string;
  objectname: string;
  peeled: string;
  type: string;
  creatordate: number;
  committerdate: number;
  authorName: string;
  authorEmail: string;
  subject: string;
  symref: string;
  upstream: string;
  aheadBehind: string;
}

const FMT = '%(refname)%00%(objectname)%00%(*objectname)%00%(objecttype)%00%(creatordate:unix)%00%(committerdate:unix)%00%(authorname)%00%(authoremail)%00%(subject)%00%(symref)%00%(upstream)%00%(ahead-behind:HEAD)%00';

/** Parses a unix timestamp field, defaulting non-finite values to 0. */
function unixTime(value: string | undefined): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/** Parses for-each-ref -z output lines. */
export function parseForEachRef(text: string): RefInfo[] {
  const out: RefInfo[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const p = line.split('\x00');
    if (p.length < 3) continue;
    const full = p[0];
    let short = full;
    for (const pre of ['refs/heads/', 'refs/tags/', 'refs/remotes/']) {
      if (full.startsWith(pre)) { short = full.slice(pre.length); break; }
    }
    out.push({
      fullRef: full, short, objectname: p[1] ?? '', peeled: p[2] ?? '', type: p[3] ?? '',
      creatordate: unixTime(p[4]), committerdate: unixTime(p[5]),
      authorName: p[6] ?? '', authorEmail: p[7] ?? '', subject: p[8] ?? '',
      symref: p[9] ?? '', upstream: p[10] ?? '', aheadBehind: p[11] ?? '',
    });
  }
  return out;
}

/** Memoized listRefs results, validated against HEAD + all current ref tips. */
interface ListRefsMemoEntry { validation: string; promise: Promise<RefInfo[]>; }
const listRefsMemo = new Map<string, ListRefsMemoEntry>();
/** In-flight refsValidation spawns, shared by concurrent listRefs calls. */
const refsValidationInflight = new Map<string, Promise<string>>();
const MAX_LIST_REFS_MEMO = 128;

/** FNV hash for refs-validation strings (mirrors fingerprint() in git/repo). */
function fnvHash(text: string): string {
  let h1 = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h1 = Math.imul(h1 ^ text.charCodeAt(i), 0x01000193) >>> 0; }
  return h1.toString(16);
}

/**
 * Validation hash for memoized ref listings: HEAD content plus every ref's
 * name and tip (a plain for-each-ref, far cheaper than the full FMT listing
 * on repos with many refs). Any ref move changes the hash and invalidates
 * memoized listings, matching the inputs fingerprint() already trusts.
 */
async function refsValidation(repo: Repo): Promise<string> {
  const inflight = refsValidationInflight.get(repo.gitDir);
  if (inflight) return inflight;
  const promise = (async (): Promise<string> => {
    let head = '';
    try { head = await Bun.file(join(repo.gitDir, 'HEAD')).text(); } catch { head = ''; }
    try {
      const r = await runGit(targetOf(repo), ['for-each-ref', '--format=%(refname)%00%(objectname)']);
      return fnvHash(`${head}\n${r.text}`);
    } catch {
      // Validation must never fail a page: an unmatchable hash just bypasses the memo.
      return fnvHash(`${head}\n!validation-failed:${Date.now()}:${Math.random()}`);
    }
  })();
  refsValidationInflight.set(repo.gitDir, promise);
  try {
    return await promise;
  } finally {
    if (refsValidationInflight.get(repo.gitDir) === promise) refsValidationInflight.delete(repo.gitDir);
  }
}

/**
 * Lists refs matching a pattern (default all under refs/). Results are
 * memoized per repo + pattern and reused while refsValidation is unchanged,
 * so per-request ref listings (ref selectors, ref-path resolution) do not
 * respawn the heavyweight formatted for-each-ref on every page.
 */
export async function listRefs(repo: Repo, pattern?: string): Promise<RefInfo[]> {
  const args = ['for-each-ref', `--format=${FMT}`];
  if (pattern) {
    try {
      args.push(assertSafeRev(pattern));
    } catch {
      return [];
    }
  }
  const key = `${repo.gitDir}\0${pattern ?? ''}`;
  const validation = await refsValidation(repo);
  const hit = listRefsMemo.get(key);
  if (hit && hit.validation === validation) return hit.promise;
  const promise = (async (): Promise<RefInfo[]> => {
    const r = await runGit(targetOf(repo), args);
    if (!r.ok) return [];
    return parseForEachRef(r.text);
  })().catch((): RefInfo[] => {
    listRefsMemo.delete(key);
    return [];
  });
  listRefsMemo.set(key, { validation, promise });
  while (listRefsMemo.size > MAX_LIST_REFS_MEMO) {
    const oldest = listRefsMemo.keys().next().value;
    if (oldest === undefined) break;
    listRefsMemo.delete(oldest);
  }
  return promise;
}

/** Local branches. */
export async function listBranches(repo: Repo): Promise<RefInfo[]> {
  return listRefs(repo, 'refs/heads');
}
/** Tags. */
export async function listTags(repo: Repo): Promise<RefInfo[]> {
  return listRefs(repo, 'refs/tags');
}
/** Remote-tracking branches. */
export async function listRemotesRefs(repo: Repo): Promise<RefInfo[]> {
  return listRefs(repo, 'refs/remotes');
}

/** Shared rev-parse --verify helper behind verifyCommit/verifyObject. */
async function verifyAs(repo: Repo, rev: string, kind: 'commit' | 'object'): Promise<string | null> {
  let safeRev: string;
  try {
    safeRev = assertSafeRev(rev);
  } catch {
    return null;
  }
  const r = await runGit(targetOf(repo), ['rev-parse', '--verify', '--end-of-options', `${safeRev}^{${kind}}`]);
  return r.ok ? r.text.trim() : null;
}

/** Verifies a rev resolves to a commit; returns sha or null. */
export async function verifyCommit(repo: Repo, rev: string): Promise<string | null> {
  return verifyAs(repo, rev, 'commit');
}

/** Verifies a rev resolves to any object; returns sha or null. */
export async function verifyObject(repo: Repo, rev: string): Promise<string | null> {
  return verifyAs(repo, rev, 'object');
}

/** HEAD state: branch name or detached sha, unborn flag. */
export interface HeadState {
  branch: string | null;
  sha: string | null;
  detached: boolean;
  unborn: boolean;
}

/** HEAD state for a repo (one rev-parse spawn when HEAD is symbolic). */
export async function headInfo(repo: Repo): Promise<HeadState> {
  let head = '';
  try { head = await Bun.file(join(repo.gitDir, 'HEAD')).text(); } catch { head = ''; }
  head = head.trim();
  if (head.startsWith('ref:')) {
    const ref = head.slice(4).trim();
    const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
    const sha = await verifyCommit(repo, ref);
    return { branch, sha, detached: false, unborn: sha === null };
  }
  if (/^[0-9a-f]{4,64}$/.test(head)) return { branch: null, sha: head, detached: true, unborn: false };
  return { branch: null, sha: null, detached: false, unborn: true };
}

/** Default branch for a repo. */
export async function defaultBranch(repo: Repo): Promise<string | null> {
  const head = await headInfo(repo);
  if (head.branch) return head.branch;
  if (repo.isBare) {
    const remotes = await listRemotesRefs(repo);
    const remoteHead = remotes.find((r) => r.short.endsWith('/HEAD') && r.symref);
    if (remoteHead) {
      const target = remoteHead.symref.replace(/^refs\/remotes\//, '');
      const parts = target.split('/');
      if (parts.length > 1) return parts.slice(1).join('/');
      return target;
    }
    const branches = await listBranches(repo);
    for (const pref of ['main', 'master']) {
      if (branches.some((b) => b.short === pref)) return pref;
    }
    return branches[0]?.short ?? null;
  }
  return null;
}

/** Ahead/behind counts between two revs via rev-list --left-right --count. */
export async function aheadBehind(repo: Repo, left: string, right: string): Promise<{ ahead: number; behind: number }> {
  let range: string;
  try {
    range = `${assertSafeRev(left)}...${assertSafeRev(right)}`;
  } catch {
    return { ahead: 0, behind: 0 };
  }
  const r = await runGit(targetOf(repo), ['rev-list', '--left-right', '--count', '--end-of-options', range]);
  if (!r.ok) return { ahead: 0, behind: 0 };
  const parts = r.text.trim().split(/\s+/);
  const ahead = Number(parts[0] ?? 0);
  const behind = Number(parts[1] ?? 0);
  return { ahead: Number.isFinite(ahead) ? ahead : 0, behind: Number.isFinite(behind) ? behind : 0 };
}

/** Refs whose storage path is shown in UI. */
export async function refStoragePath(repo: Repo, fullRef: string): Promise<string> {
  const loose = join(repo.commonDir ?? repo.gitDir, fullRef);
  if (await pathExists(loose)) return loose;
  return join(repo.commonDir ?? repo.gitDir, 'packed-refs');
}

/** Branches/tags containing a sha (capped). */
export async function containingRefs(repo: Repo, sha: string, cap = 50): Promise<string[]> {
  let safeSha: string;
  try {
    safeSha = assertSafeRev(sha);
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const pat of ['refs/heads', 'refs/tags']) {
    const r = await runGit(targetOf(repo), ['for-each-ref', '--contains', safeSha, `--format=%(refname)`, pat]);
    if (r.ok) {
      for (const line of r.text.split('\n')) {
        const t = line.trim();
        if (t) { out.push(t); if (out.length >= cap) return out; }
      }
    }
  }
  return out;
}

/** True if sha is contained in any ref under pattern. */
export async function isContained(repo: Repo, sha: string, pattern: string): Promise<boolean> {
  let safeSha: string;
  let safePattern: string;
  try {
    safeSha = assertSafeRev(sha);
    safePattern = assertSafeRev(pattern);
  } catch {
    return false;
  }
  const r = await runGit(targetOf(repo), ['for-each-ref', '--contains', safeSha, '--format=%(refname)', safePattern]);
  return r.ok && r.text.trim().length > 0;
}

/** All sharable ref short names (for longest-prefix resolution). */
export function candidateRefNames(refs: RefInfo[]): string[] {
  const names = new Set<string>();
  for (const r of refs) {
    names.add(r.short);
    names.add(r.fullRef);
  }
  return [...names];
}

/**
 * Pure longest-prefix ref resolution: given remaining path segments and
 * candidate ref names, returns {ref, rest} for the longest matching join.
 */
export function splitRefPath(segments: string[], candidates: string[]): { ref: string; rest: string[] } | null {
  if (segments.length === 0) return null;
  const set = new Set(candidates);
  for (let n = segments.length; n >= 1; n--) {
    const cand = segments.slice(0, n).join('/');
    if (set.has(cand)) return { ref: cand, rest: segments.slice(n) };
    // short sha / HEAD handled by caller via verify
  }
  return null;
}
