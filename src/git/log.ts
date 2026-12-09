/** Commit listing, graph lanes, last-commit-per-entry. */
import { existsSync } from 'node:fs';
import type { Repo } from '../context';
import { runGit } from './exec';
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
function logFormat(withBody: boolean): string {
  const fields = ['%H', '%P', '%an', '%ae', '%at', '%cn', '%ce', '%ct', '%s', '%D', gpgExists() ? '%G?' : '%x2d'];
  if (withBody) fields.push('%B');
  return fields.join(`%x1f`) + `%x1e`;
}

/** Parses log output in REC/FIELD format. */
export function parseLog(text: string): CommitInfo[] {
  const out: CommitInfo[] = [];
  for (const rec of text.split(REC)) {
    const trimmed = rec.replace(/^\n/, '');
    if (!trimmed.trim()) continue;
    const f = trimmed.split(FIELD);
    out.push({
      sha: f[0] ?? '', parents: (f[1] ?? '').split(/\s+/).filter(Boolean),
      authorName: f[2] ?? '', authorEmail: f[3] ?? '', authorDate: Number(f[4] ?? 0),
      committerName: f[5] ?? '', committerEmail: f[6] ?? '', committerDate: Number(f[7] ?? 0),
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
  topoOrder?: boolean;
  allRefs?: boolean;
  afterSha?: string;
}

/** Lists commits. */
export async function listCommits(repo: Repo, opts: LogOptions): Promise<CommitInfo[]> {
  const args: string[] = ['log', `--format=${logFormat(opts.withBody ?? false)}`, '-z'];
  if (opts.topoOrder) args.push('--topo-order');
  args.push(`--max-count=${opts.limit ?? 50}`);
  if (opts.skip) args.push(`--skip=${opts.skip}`);
  if (opts.firstParent) args.push('--first-parent');
  if (opts.noMerges) args.push('--no-merges');
  if (opts.follow && opts.path) args.push('--follow');
  if (opts.author) args.push(`--author=${opts.author}`);
  if (opts.since) args.push(`--since=${opts.since}`);
  if (opts.until) args.push(`--until=${opts.until}`);
  if (opts.grep) { args.push('--grep', opts.grep, '-i'); }
  if (opts.pickaxe) args.push(`-S${opts.pickaxe}`);
  if (opts.regexChange) args.push(`-G${opts.regexChange}`);
  if (opts.allRefs) args.push('--all');
  else if (opts.ref) args.push(opts.ref);
  if (opts.path) { args.push('--', opts.path); }
  const r = await runGit(targetOf(repo), args, { maxBytes: 64 * 1024 * 1024 });
  if (!r.ok) return [];
  return parseLog(r.text.replace(/\x00/g, ''));
}

/** Counts commits reachable from ref (optionally path-limited). */
export async function countCommits(repo: Repo, ref: string, path?: string): Promise<number> {
  const args = ['rev-list', '--count', ref];
  if (path) args.push('--', path);
  const r = await runGit(targetOf(repo), args);
  return r.ok ? Number(r.text.trim()) || 0 : 0;
}

/** Single commit by sha/rev. */
export async function getCommit(repo: Repo, rev: string): Promise<CommitInfo | null> {
  const rows = await listCommits(repo, { ref: rev, limit: 1, withBody: true });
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
  const args = [
    'log', '-z', '--format=%H%x00%ct%x00%an%x00%s%x00', '--name-only',
    '--max-count=5000', ref, '--', dirPath || '.',
  ];
  const start = Date.now();
  const r = await runGit(targetOf(repo), args, { timeoutMs: 5000, maxBytes: 64 * 1024 * 1024 });
  if (!r.ok) return result;
  const records = r.text.split('\x00');
  // -z --name-only format is awkward; parse heuristically: headers appear as
  // "<sha>\0<ct>\0<author>\0<subject>\0\n<paths…>\0" groups. Fallback below
  // reconstructs by scanning for 40-hex tokens.
  let cur: { sha: string; date: number; author: string; subject: string } | null = null;
  const assign = (p: string, c: EntryCommit): void => {
    if (!p || p.startsWith('.git')) return;
    const rel = prefix && p.startsWith(prefix) ? p.slice(prefix.length) : p;
    const child = rel.split('/')[0];
    if (child && entries.includes(child) && !result.has(child)) result.set(child, c);
  };
  for (const tokRaw of records) {
    const tok = tokRaw.replace(/^\n+/, '');
    if (!tok) continue;
    if (/^[0-9a-f]{40}$/.test(tok)) {
      cur = { sha: tok, date: 0, author: '', subject: '' };
      continue;
    }
    if (cur && cur.date === 0 && /^\d+$/.test(tok.trim())) { cur.date = Number(tok.trim()); continue; }
    if (cur && cur.author === '' && cur.subject === '') { cur.author = tok; continue; }
    if (cur && cur.subject === '') {
      cur.subject = tok;
      if (result.size >= entries.length) break;
      continue;
    }
    if (cur) {
      for (const line of tok.split('\n')) {
        const p = line.trim();
        if (p) assign(p, { sha: cur.sha, date: cur.date, author: cur.author, subject: cur.subject });
      }
      if (result.size >= entries.length) break;
      if (Date.now() - start > 5000) break;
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
