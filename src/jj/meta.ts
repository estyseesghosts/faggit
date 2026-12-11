/** Read-only Jujutsu metadata API on top of runJj (never spawns for non-jj repos). */
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Repo } from '../context';
import { jjAvailable, runJj } from './exec';

/** Metadata for one commit within the jj view of a repo. */
export interface JjCommitMeta {
  changeId: string;
  commitId: string;
  bookmarks: string[];
  workingCopy: boolean;
  conflicted: boolean;
  empty: boolean;
  immutable: boolean;
  divergent: boolean;
}

/** One bookmark (local when `remote` is null, remote-tracking otherwise). */
export interface JjBookmark {
  name: string;
  remote: string | null;
  target: string;
  tracked: boolean;
  conflicted: boolean;
}

/** One operation-log entry. */
export interface JjOp {
  id: string;
  user: string;
  time: string;
  description: string;
}

/** One jj workspace. */
export interface JjWorkspace {
  name: string;
  root: string;
  commitId: string;
  changeId: string;
}

/** One evolog entry (a previous version of a change). */
export interface JjEvologEntry {
  commitId: string;
  changeId: string;
  description: string;
  time: string;
  operation: string;
}

/** The working-copy commit (`@`) of a jj repo. */
export interface JjHead {
  commitId: string;
  changeId: string;
  parentCommitId: string;
  empty: boolean;
  conflicted: boolean;
  description: string;
  bookmarks: string[];
}

interface RawCommitMeta extends JjCommitMeta {
  parents: string[];
  description: string;
}

// Templates verified live against jj 0.48.0. JSON lines keep parsing robust
// against separators appearing in descriptions/bookmark names. In these JS
// strings "\\n" is the two-character escape jj's template parser expects.
const COMMIT_TEMPLATE = 'json({"commit_id" => commit_id, "change_id" => change_id.short(12), "bookmarks" => local_bookmarks.map(|b| b.name()), "working_copy" => current_working_copy, "conflicted" => conflict, "empty" => empty, "immutable" => immutable, "divergent" => divergent, "parents" => parents.map(|c| c.commit_id()), "description" => description.first_line()}) ++ "\\n"';
const BOOKMARK_TEMPLATE = 'json({"name" => name, "remote" => remote, "target" => if(normal_target, normal_target.commit_id(), ""), "tracked" => tracked, "conflicted" => conflict}) ++ "\\n"';
const OP_TEMPLATE = 'json({"id" => id, "user" => user, "time" => time.start().format("%Y-%m-%dT%H:%M:%SZ"), "description" => description.first_line()}) ++ "\\n"';
const WORKSPACE_TEMPLATE = 'json({"name" => name, "root" => if(root, root.absolute(), ""), "commit_id" => target.commit_id(), "change_id" => target.change_id().short(12)}) ++ "\\n"';
const EVOLOG_TEMPLATE = 'json({"commit_id" => commit.commit_id(), "change_id" => commit.change_id().short(12), "description" => commit.description().first_line(), "time" => operation.time().start().format("%Y-%m-%dT%H:%M:%SZ"), "operation" => operation.id()}) ++ "\\n"';
const COMMIT_ID_TEMPLATE = 'commit_id ++ "\\n"';

const CACHE_LIMIT = 256;
const COMMIT_ID_BATCH = 100;
const CACHE = new Map<string, Promise<unknown>>();
const HEX_ID = /^[0-9a-fA-F]{4,64}$/;
const OP_ID = /^[0-9a-fA-F]{4,128}$/;

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asBool(value: unknown): boolean {
  return value === true;
}

function asStringList(value: unknown): string[] {
  if (typeof value === 'string') return value ? [value] : [];
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') out.push(item);
  }
  return out;
}

function parseJsonLines(text: string): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        out.push(parsed as Record<string, unknown>);
      }
    } catch { /* skip incomplete/non-JSON lines (e.g. a truncated tail) */ }
  }
  return out;
}

function isSafeRevArg(rev: string): boolean {
  return rev.length > 0 && rev.length <= 512 && !/[\u0000-\u001f\u007f]/.test(rev);
}

/** Current jj operation head id(s); '' when unknown (heads dir or file). */
async function readOpId(repo: Repo): Promise<string> {
  if (!repo.jj) return '';
  const headsPath = join(repo.jj.repoDir, 'op_heads', 'heads');
  try {
    const st = await stat(headsPath);
    if (st.isDirectory()) {
      const entries = await readdir(headsPath);
      entries.sort();
      return entries.join(',');
    }
    try { return (await readFile(headsPath, 'utf8')).trim(); } catch { return ''; }
  } catch { return ''; }
}

async function cached<T>(key: string, producer: () => Promise<T>): Promise<T> {
  const existing = CACHE.get(key);
  if (existing) {
    CACHE.delete(key);
    CACHE.set(key, existing);
    return existing as Promise<T>;
  }
  const promise = producer();
  CACHE.set(key, promise as Promise<unknown>);
  while (CACHE.size > CACHE_LIMIT) {
    const oldest = CACHE.keys().next().value;
    if (oldest === undefined) break;
    CACHE.delete(oldest);
  }
  return promise;
}

async function cacheKey(repo: Repo, suffix: string): Promise<string> {
  const opId = await readOpId(repo);
  const root = repo.jj ? repo.jj.root : '';
  return `${repo.id}:${root}:${opId}:${suffix}`;
}

async function jjReady(repo: Repo): Promise<boolean> {
  if (!repo.jj) return false;
  return (await jjAvailable()) !== null;
}

function rawToMeta(raw: RawCommitMeta): JjCommitMeta {
  return {
    changeId: raw.changeId,
    commitId: raw.commitId,
    bookmarks: raw.bookmarks,
    workingCopy: raw.workingCopy,
    conflicted: raw.conflicted,
    empty: raw.empty,
    immutable: raw.immutable,
    divergent: raw.divergent,
  };
}

function parseCommitMetas(text: string): RawCommitMeta[] {
  const out: RawCommitMeta[] = [];
  for (const row of parseJsonLines(text)) {
    const commitId = asString(row['commit_id']);
    if (!commitId) continue;
    out.push({
      changeId: asString(row['change_id']),
      commitId,
      bookmarks: asStringList(row['bookmarks']),
      workingCopy: asBool(row['working_copy']),
      conflicted: asBool(row['conflicted']),
      empty: asBool(row['empty']),
      immutable: asBool(row['immutable']),
      divergent: asBool(row['divergent']),
      parents: asStringList(row['parents']),
      description: asString(row['description']),
    });
  }
  return out;
}

async function runMeta(repo: Repo, args: string[], maxBytes?: number): Promise<string> {
  if (!repo.jj) return '';
  if (!(await jjAvailable())) return '';
  try {
    const result = await runJj(repo.jj.root, args, maxBytes !== undefined ? { maxBytes } : {});
    return result.code === 0 ? result.text : '';
  } catch { return ''; }
}

/** Metadata for `@`: commit/change ids, first parent, flags, description. */
export async function jjHead(repo: Repo): Promise<JjHead | null> {
  if (!repo.jj) return null;
  const key = await cacheKey(repo, 'head');
  return cached(key, async (): Promise<JjHead | null> => {
    if (!(await jjReady(repo))) return null;
    const text = await runMeta(repo, ['log', '--no-graph', '-r', '@', '-T', COMMIT_TEMPLATE]);
    const rows = parseCommitMetas(text);
    const raw = rows[0];
    if (!raw) return null;
    return {
      commitId: raw.commitId,
      changeId: raw.changeId,
      parentCommitId: raw.parents[0] ?? '',
      empty: raw.empty,
      conflicted: raw.conflicted,
      description: raw.description,
      bookmarks: raw.bookmarks,
    };
  });
}

/** Metadata for the given commit ids, keyed by commit id. */
export async function jjCommitMeta(repo: Repo, commitIds: string[]): Promise<Map<string, JjCommitMeta>> {
  const empty = new Map<string, JjCommitMeta>();
  if (!repo.jj || commitIds.length === 0) return empty;
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const id of commitIds) {
    if (!HEX_ID.test(id)) continue;
    const normalized = id.toLowerCase();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    ids.push(normalized);
  }
  if (ids.length === 0) return empty;
  const sorted = [...ids].sort();
  const key = await cacheKey(repo, `commits:${sorted.join(',')}`);
  return cached(key, async (): Promise<Map<string, JjCommitMeta>> => {
    const out = new Map<string, JjCommitMeta>();
    if (!(await jjReady(repo))) return out;
    for (let i = 0; i < ids.length; i += COMMIT_ID_BATCH) {
      const batch = ids.slice(i, i + COMMIT_ID_BATCH);
      const revset = batch.join('|');
      const text = await runMeta(repo, ['log', '--no-graph', '-r', revset, '-T', COMMIT_TEMPLATE]);
      const rows = parseCommitMetas(text);
      if (rows.length === 0 && batch.length > 1) {
        // One unknown/ambiguous id fails the whole revset; retry singly so
        // the valid ids in the batch still resolve.
        for (const id of batch) {
          const single = await runMeta(repo, ['log', '--no-graph', '-r', id, '-T', COMMIT_TEMPLATE]);
          for (const raw of parseCommitMetas(single)) {
            out.set(raw.commitId, rawToMeta(raw));
          }
        }
        continue;
      }
      for (const raw of rows) {
        out.set(raw.commitId, rawToMeta(raw));
      }
    }
    return out;
  });
}

/** All bookmarks (local and remote-tracking) via `bookmark list -a`. */
export async function jjBookmarks(repo: Repo): Promise<JjBookmark[]> {
  if (!repo.jj) return [];
  const key = await cacheKey(repo, 'bookmarks');
  return cached(key, async (): Promise<JjBookmark[]> => {
    if (!(await jjReady(repo))) return [];
    const text = await runMeta(repo, ['bookmark', 'list', '-a', '-T', BOOKMARK_TEMPLATE]);
    const out: JjBookmark[] = [];
    for (const row of parseJsonLines(text)) {
      const name = asString(row['name']);
      if (!name) continue;
      const remoteRaw = row['remote'];
      out.push({
        name,
        remote: typeof remoteRaw === 'string' && remoteRaw !== '' ? remoteRaw : null,
        target: asString(row['target']),
        tracked: asBool(row['tracked']),
        conflicted: asBool(row['conflicted']),
      });
    }
    return out;
  });
}

/** The most recent `limit` operations, newest first. */
export async function jjOpLog(repo: Repo, limit: number): Promise<JjOp[]> {
  if (!repo.jj) return [];
  const capped = Number.isFinite(limit) ? Math.floor(limit) : 0;
  if (capped < 1) return [];
  const bounded = Math.min(capped, 1000);
  const key = await cacheKey(repo, `oplog:${bounded}`);
  return cached(key, async (): Promise<JjOp[]> => {
    if (!(await jjReady(repo))) return [];
    const text = await runMeta(repo, ['op', 'log', '--no-graph', '-n', String(bounded), '-T', OP_TEMPLATE]);
    const out: JjOp[] = [];
    for (const row of parseJsonLines(text)) {
      const id = asString(row['id']);
      if (!id) continue;
      out.push({
        id,
        user: asString(row['user']),
        time: asString(row['time']),
        description: asString(row['description']),
      });
    }
    return out;
  });
}

/** Text patch for one operation (`op show <id> -p`); '' when unavailable. */
export async function jjOpShow(repo: Repo, opId: string): Promise<string> {
  if (!repo.jj || !OP_ID.test(opId)) return '';
  const key = await cacheKey(repo, `opshow:${opId.toLowerCase()}`);
  return cached(key, async (): Promise<string> => {
    if (!(await jjReady(repo))) return '';
    return runMeta(repo, ['op', 'show', opId, '-p'], 16 * 1024 * 1024);
  });
}

/** All workspaces with their working-copy commits. */
export async function jjWorkspaces(repo: Repo): Promise<JjWorkspace[]> {
  if (!repo.jj) return [];
  const key = await cacheKey(repo, 'workspaces');
  return cached(key, async (): Promise<JjWorkspace[]> => {
    if (!(await jjReady(repo))) return [];
    const text = await runMeta(repo, ['workspace', 'list', '-T', WORKSPACE_TEMPLATE]);
    const out: JjWorkspace[] = [];
    for (const row of parseJsonLines(text)) {
      const name = asString(row['name']);
      if (!name) continue;
      out.push({
        name,
        root: asString(row['root']),
        commitId: asString(row['commit_id']),
        changeId: asString(row['change_id']),
      });
    }
    return out;
  });
}

/** Evolution history of the change identified by `rev`, newest first. */
export async function jjEvolog(repo: Repo, rev: string, limit: number): Promise<JjEvologEntry[]> {
  if (!repo.jj || !isSafeRevArg(rev) || rev.startsWith('-')) return [];
  const capped = Number.isFinite(limit) ? Math.floor(limit) : 0;
  if (capped < 1) return [];
  const bounded = Math.min(capped, 1000);
  const key = await cacheKey(repo, `evolog:${rev}:${bounded}`);
  return cached(key, async (): Promise<JjEvologEntry[]> => {
    if (!(await jjReady(repo))) return [];
    const text = await runMeta(repo, ['evolog', '-r', rev, '-n', String(bounded), '--no-graph', '-T', EVOLOG_TEMPLATE]);
    const out: JjEvologEntry[] = [];
    for (const row of parseJsonLines(text)) {
      const commitId = asString(row['commit_id']);
      if (!commitId) continue;
      out.push({
        commitId,
        changeId: asString(row['change_id']),
        description: asString(row['description']),
        time: asString(row['time']),
        operation: asString(row['operation']),
      });
    }
    return out;
  });
}

/** `jj status` text with the working copy ignored (never snapshots). */
export async function jjStatusText(repo: Repo): Promise<string> {
  if (!repo.jj) return '';
  const key = await cacheKey(repo, 'status');
  return cached(key, async (): Promise<string> => {
    if (!(await jjReady(repo))) return '';
    return runMeta(repo, ['status']);
  });
}

/** Commit ids of conflicted commits (`conflicts()` revset). */
export async function jjConflictedCommitIds(repo: Repo): Promise<string[]> {
  if (!repo.jj) return [];
  const key = await cacheKey(repo, 'conflicted');
  return cached(key, async (): Promise<string[]> => {
    if (!(await jjReady(repo))) return [];
    const text = await runMeta(repo, ['log', '--no-graph', '-r', 'conflicts()', '-T', COMMIT_ID_TEMPLATE], 1024 * 1024);
    return parseCommitIdLines(text);
  });
}

/** Commit ids of `heads(all())`. */
export async function jjVisibleHeads(repo: Repo): Promise<string[]> {
  if (!repo.jj) return [];
  const key = await cacheKey(repo, 'visible-heads');
  return cached(key, async (): Promise<string[]> => {
    if (!(await jjReady(repo))) return [];
    const text = await runMeta(repo, ['log', '-r', 'heads(all())', '--no-graph', '-T', COMMIT_ID_TEMPLATE], 1024 * 1024);
    return parseCommitIdLines(text);
  });
}

function parseCommitIdLines(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const line of text.split('\n')) {
    const id = line.trim().toLowerCase();
    if (!HEX_ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Resolves a jj rev (change id, `@`/`@-`, bookmark, revset) to a commit id.
 * Returns null for hex commit ids (let git handle those) and on error.
 */
export async function resolveJjRev(repo: Repo, rev: string): Promise<string | null> {
  if (!repo.jj || !isSafeRevArg(rev)) return null;
  if (HEX_ID.test(rev)) return null;
  const key = await cacheKey(repo, `resolve:${rev}`);
  return cached(key, async (): Promise<string | null> => {
    if (!(await jjReady(repo))) return null;
    const text = await runMeta(repo, ['log', '-r', rev, '--no-graph', '-T', COMMIT_ID_TEMPLATE, '-n', '1']);
    const ids = parseCommitIdLines(text);
    return ids[0] ?? null;
  });
}
