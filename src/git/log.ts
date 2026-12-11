/** Commit listing, graph lanes, last-commit-per-entry. */
import { existsSync } from 'node:fs';
import type { Repo } from '../context';
import { assertSafeRev, runGit } from './exec';
import { targetOf } from './repo';

/** A commit summary row. */
export interface CommitInfo {
  sha: string;
  parents: string[];
  authorName: string;
  authorEmail: string;
  authorDate: number;
  committerName: string;
  committerEmail: string;
  committerDate: number;
  subject: string;
  body: string;
  decorations: string;
  signature: string;
}

const REC = '\x1e';
const FIELD = '\x1f';

/** True if gpg is on PATH (checked once). */
let gpgCache: boolean | null = null;
export function gpgExists(): boolean {
  if (gpgCache !== null) return gpgCache;
  const paths = (process.env.PATH ?? '').split(':');
  gpgCache = paths.some((p) => p && existsSync(`${p}/gpg`));
  return gpgCache;
}

/** Builds log format string. */
function logFormat(withBody: boolean, withSignature: boolean): string {
  const fields = ['%H', '%P', '%an', '%ae', '%at', '%cn', '%ce', '%ct', '%s', '%D'];
  // %G? makes git verify each commit's GPG signature: ~0.5 ms per commit when
  // gpg is installed (2.8 s for 5 000 commits vs 25 ms without). Only the
  // single-commit detail view needs it, so it is opt-in per listing.
  if (withSignature && gpgExists()) fields.push('%G?');
  if (withBody) fields.push('%B');
  return fields.join(`%x1f`) + `%x1e`;
}

/** Parses a unix timestamp field, defaulting non-finite values to 0. */
function unixTime(value: string | undefined): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Shared splitter for REC/FIELD-delimited output: returns one field array
 * per non-empty record. A crafted commit body containing REC splits into
 * bogus records; callers validate record shape (e.g. sha) before use.
 */
export function parseDelimitedRecords(text: string): string[][] {
  const out: string[][] = [];
  for (const rec of text.split(REC)) {
    const trimmed = rec.replace(/^\n/, '');
    if (!trimmed.trim()) continue;
    out.push(trimmed.split(FIELD));
  }
  return out;
}

/** Parses log output in REC/FIELD format. */
export function parseLog(text: string): CommitInfo[] {
  const out: CommitInfo[] = [];
  for (const f of parseDelimitedRecords(text)) {
    const sha = f[0] ?? '';
    // A genuine %H field is a full 40-hex (SHA-1) or 64-hex (SHA-256) id.
    // Records failing this are fragments from a REC byte embedded in a
    // crafted commit message, not commits.
    if (!/^[0-9a-f]{40,64}$/.test(sha)) continue;
    out.push({
      sha, parents: (f[1] ?? '').split(/\s+/).filter(Boolean),
      authorName: f[2] ?? '', authorEmail: f[3] ?? '', authorDate: unixTime(f[4]),
      committerName: f[5] ?? '', committerEmail: f[6] ?? '', committerDate: unixTime(f[7]),
      subject: f[8] ?? '', decorations: f[9] ?? '', signature: f[10] ?? '',
      body: f.slice(11).join(FIELD),
    });
  }
  return out;
}

/** Options for commit listing. */
export interface LogOptions {
  ref: string;
  path?: string;
  limit?: number;
  skip?: number;
  author?: string;
  since?: string;
  until?: string;
  grep?: string;
  pickaxe?: string;
  regexChange?: string;
  firstParent?: boolean;
  noMerges?: boolean;
  follow?: boolean;
  withBody?: boolean;
  /** Verify GPG signatures per commit (expensive; use only for single commits). */
  withSignature?: boolean;
  topoOrder?: boolean;
  allRefs?: boolean;
  afterSha?: string;
}

/** Lists commits. */
export async function listCommits(repo: Repo, opts: LogOptions): Promise<CommitInfo[]> {
  const args: string[] = ['log', `--format=${logFormat(opts.withBody ?? false, opts.withSignature ?? false)}`, '-z'];
  if (opts.topoOrder) args.push('--topo-order');
  args.push(`--max-count=${opts.limit ?? 50}`);
  if (opts.skip) args.push(`--skip=${opts.skip}`);
  if (opts.firstParent) args.push('--first-parent');
  if (opts.noMerges) args.push('--no-merges');
  if (opts.follow && opts.path) args.push('--follow');
  if (opts.author) args.push(`--author=${opts.author}`);
  if (opts.since) args.push(`--since=${opts.since}`);
  if (opts.until) args.push(`--until=${opts.until}`);
  if (opts.grep) { args.push(`--grep=${opts.grep}`, '-i'); }
  if (opts.pickaxe) args.push(`-S${opts.pickaxe}`);
  if (opts.regexChange) args.push(`-G${opts.regexChange}`);
  if (opts.allRefs) args.push('--all');
  else if (opts.ref) {
    try {
      args.push('--end-of-options', assertSafeRev(opts.ref));
    } catch {
      return [];
    }
  }
  if (opts.path) { args.push('--', opts.path); }
  const r = await runGit(targetOf(repo), args, { maxBytes: 64 * 1024 * 1024 });
  if (!r.ok || r.truncated || r.timedOut) return [];
  return parseLog(r.text.replace(/\x00/g, ''));
}

/** Counts commits reachable from ref (optionally path-limited). */
export async function countCommits(repo: Repo, ref: string, path?: string): Promise<number> {
  let safeRef: string;
  try {
    safeRef = assertSafeRev(ref);
  } catch {
    return 0;
  }
  const args = ['rev-list', '--count', '--end-of-options', safeRef];
  if (path) args.push('--', path);
  const r = await runGit(targetOf(repo), args);
  if (!r.ok) return 0;
  const n = Number(r.text.trim());
  return Number.isFinite(n) ? n : 0;
}

/** Single commit by sha/rev. */
export async function getCommit(repo: Repo, rev: string): Promise<CommitInfo | null> {
  const rows = await listCommits(repo, { ref: rev, limit: 1, withBody: true, withSignature: true });
  return rows[0] ?? null;
}

/** Latest commit touching a path. */
export async function lastCommitTouching(repo: Repo, ref: string, path: string): Promise<CommitInfo | null> {
  const rows = await listCommits(repo, { ref, path: path || undefined, limit: 1 });
  return rows[0] ?? null;
}

/** Graph lane assignment for a page of commits. */
export interface GraphData {
  lanes: Map<string, number>;
  maxLane: number;
  edges: Array<{ fromSha: string; toSha: string; fromLane: number; toLane: number }>;
}

/** Computes lanes for commits (handles octopus merges and roots). */
export function computeLanes(commits: CommitInfo[]): GraphData {
  const lanes = new Map<string, number>();
  const edges: GraphData['edges'] = [];
  let active: Array<string | null> = [];
  let maxLane = 0;
  const findLane = (sha: string): number => active.indexOf(sha);
  for (const c of commits) {
    let lane = findLane(c.sha);
    if (lane < 0) {
      lane = active.indexOf(null);
      if (lane < 0) { lane = active.length; active.push(null); }
      active[lane] = c.sha;
    }
    lanes.set(c.sha, lane);
    maxLane = Math.max(maxLane, lane);
    const parents = c.parents;
    if (parents.length === 0) {
      active[lane] = null;
      continue;
    }
    // First parent keeps lane.
    const first = parents[0];
    active[lane] = first;
    edges.push({ fromSha: c.sha, toSha: first, fromLane: lane, toLane: findLane(first) >= 0 ? findLane(first) : lane });
    // Extra parents get own lanes if not already tracked.
    for (let i = 1; i < parents.length; i++) {
      const p = parents[i];
      let pl = findLane(p);
      if (pl < 0) {
        pl = active.indexOf(null);
        if (pl < 0) { pl = active.length; active.push(null); }
        active[pl] = p;
      }
      edges.push({ fromSha: c.sha, toSha: p, fromLane: lane, toLane: pl });
      maxLane = Math.max(maxLane, pl);
    }
    // Compact trailing nulls.
    while (active.length > 0 && active[active.length - 1] === null) active.pop();
  }
  return { lanes, maxLane, edges };
}

/** Result of last-commit-per-entry. */
export interface EntryCommit { sha: string; date: number; author: string; subject: string; }

/**
 * Streams log to find the latest commit touching each direct child of path.
 * Stops when all assigned, 5000 commits, or 5s.
 */
export async function lastCommitPerEntry(
  repo: Repo, ref: string, dirPath: string, entries: string[],
): Promise<Map<string, EntryCommit>> {
  const result = new Map<string, EntryCommit>();
  if (entries.length === 0) return result;
  const prefix = dirPath ? `${dirPath.replace(/\/$/, '')}/` : '';
  let safeRef: string;
  try {
    safeRef = assertSafeRev(ref);
  } catch {
    return result;
  }
  // Structured format (verified against git): each record starts with REC,
  // then sha/ct/author/subject FIELD-separated, then a NUL terminator, a
  // newline, and the NUL-separated --name-only paths. Splitting paths on
  // NUL (not '\n') keeps filenames containing newlines intact, and the
  // FIELD positions do not shift when author/subject are empty.
  const args = [
    'log', '-z', '--format=%x1e%H%x1f%ct%x1f%an%x1f%s%x1f', '--name-only',
    '--max-count=5000', '--end-of-options', safeRef, '--', dirPath || '.',
  ];
  const start = Date.now();
  const r = await runGit(targetOf(repo), args, { timeoutMs: 5000, maxBytes: 64 * 1024 * 1024 });
  const assign = (p: string, c: EntryCommit): void => {
    if (!p || p.startsWith('.git')) return;
    const rel = prefix && p.startsWith(prefix) ? p.slice(prefix.length) : p;
    const child = rel.split('/')[0];
    if (child && entries.includes(child) && !result.has(child)) result.set(child, c);
  };
  // Partial output (truncated/timed out) is not parsed as complete; the
  // per-entry fallback below fills any unassigned entries accurately.
  if (r.ok && !r.truncated && !r.timedOut) {
    for (const rec of r.text.split(REC)) {
      if (result.size >= entries.length) break;
      if (Date.now() - start > 5000) break;
      const trimmed = rec.replace(/^\n/, '');
      if (!trimmed.trim()) continue;
      const f = trimmed.split(FIELD);
      const sha = f[0] ?? '';
      if (!/^[0-9a-f]{40,64}$/.test(sha)) continue;
      const cur: EntryCommit = { sha, date: unixTime(f[1]), author: f[2] ?? '', subject: f[3] ?? '' };
      // Everything after the 4th FIELD is "\0[\n]<path>\0[<path>\0...]".
      // Re-joining with FIELD first reconstructs paths containing FIELD.
      const rest = f.slice(4).join(FIELD);
      const toks = rest.split('\x00');
      let first = true;
      for (const tok of toks) {
        if (!tok) continue;
        const p = first ? tok.replace(/^\n/, '') : tok;
        first = false;
        if (p) assign(p, cur);
        if (result.size >= entries.length) break;
      }
    }
  }
  // Fallback per-entry for anything unassigned (keeps UI correct).
  if (result.size < entries.length) {
    for (const name of entries) {
      if (result.has(name)) continue;
      const p = prefix ? `${prefix}${name}` : name;
      const rows = await listCommits(repo, { ref, path: p, limit: 1 });
      const row = rows[0];
      if (row) result.set(name, { sha: row.sha, date: row.committerDate, author: row.authorName, subject: row.subject });
      if (Date.now() - start > 5000) break;
    }
  }
  return result;
}
