/** Shared page helpers: repo page chrome, resolved ref info, disk badges. */
import type { AppState, Repo } from '../../context';
import { html, raw } from '../html';
import { layout } from '../html';
import {
  repoHeader, repoTabs, pathBar, banner,
  type PathItem, type TabCounts,
} from '../components/common';
import { listBranches, listTags, headInfo, defaultBranch, type HeadState } from '../../git/refs';
import { listStashes, worktreeList } from '../../git/local';
import { getRemotes, type RemoteInfo } from '../../git/remotes';
import { repoFlags, type RepoFlags } from '../../git/meta';
import { getStatus, statusForPath, type StatusEntry } from '../../git/status';
import { approxBytes } from '../../cache';
import { join } from 'node:path';
import { fingerprint, shortenHome } from '../../git/repo';

/** Resolved ref info for a page. */
export interface Resolved {
  refLabel: string;
  sha: string | null;
  isWorktree: boolean;
  isSha: boolean;
}

/** Per-repo data shared by every repo page: refs, remotes, flags, tab counts. */
export interface RefData {
  branches: Awaited<ReturnType<typeof listBranches>>;
  tags: Awaited<ReturnType<typeof listTags>>;
  remotes: RemoteInfo[];
  def: string | null;
  counts: TabCounts;
  flags: RepoFlags;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRefData(value: unknown): value is RefData {
  if (!isRecord(value)) return false;
  if (!Array.isArray(value['branches']) || !Array.isArray(value['tags'])) return false;
  if (!Array.isArray(value['remotes'])) return false;
  if (!(typeof value['def'] === 'string' || value['def'] === null)) return false;
  const counts = value['counts'];
  if (!isRecord(counts)) return false;
  for (const key of ['branches', 'tags', 'stashes', 'worktrees', 'nested']) {
    if (typeof counts[key] !== 'number') return false;
  }
  const flags = value['flags'];
  if (!isRecord(flags)) return false;
  for (const key of ['shallow', 'partial', 'lfs', 'sparse', 'hasHooks']) {
    if (typeof flags[key] !== 'boolean') return false;
  }
  if (!(typeof flags['operation'] === 'string' || flags['operation'] === null)) return false;
  return true;
}

/**
 * Fetches (and caches) the per-repo data every repo page needs: branches,
 * tags, remotes, default branch, tab counts and repo flags. The cache key
 * embeds the repo fingerprint (see `fingerprint` in git/repo), so a ref or
 * FETCH_HEAD change invalidates entries; `flagsRef` selects the ref the
 * flags' LFS check reads `.gitattributes` from (default: the default
 * branch). Pages should call this once instead of refetching each piece.
 */
export async function refData(
  state: AppState, repo: Repo, flagsRef?: string | null,
): Promise<RefData> {
  const fp = await fingerprint(state, repo);
  const key = `refdata:${repo.id}:${fp}:${flagsRef ?? ''}`;
  const cached = state.cache.getValidated(key, isRefData);
  if (cached) return cached;
  const [branches, tags, remotes, def] = await Promise.all([
    listBranches(repo),
    listTags(repo),
    getRemotes(repo, state.config.hostMap),
    defaultBranch(repo),
  ]);
  const flags = await repoFlags(repo, flagsRef ?? def);
  const stashes = repo.isBare ? [] : await listStashes(repo);
  const wts = repo.isBare ? [] : await worktreeList(repo);
  const data: RefData = {
    branches,
    tags,
    remotes,
    def,
    counts: {
      branches: branches.length,
      tags: tags.length,
      stashes: stashes.length,
      worktrees: wts.length > 1 ? wts.length - 1 : (repo.kind === 'worktree' ? 1 : 0),
      nested: repo.children.length,
    },
    flags,
  };
  state.cache.set(key, data, approxBytes(data));
  return data;
}

/** Counts for tab pills. */
export async function tabCounts(state: AppState, repo: Repo): Promise<TabCounts> {
  return (await refData(state, repo)).counts;
}

/** Full repo chrome (header + tabs + pathbar) wrapped layout. */
export async function repoLayout(
  state: AppState, repo: Repo, title: string, activeTab: string, body: ReturnType<typeof html>,
  opts: { pathItems?: PathItem[]; extraBadges?: string[] } = {},
): Promise<string> {
  const rd = await refData(state, repo);
  const extra: string[] = [...(opts.extraBadges ?? [])];
  if (rd.flags.shallow) extra.push('shallow');
  if (rd.flags.partial) extra.push('partial');
  if (rd.flags.lfs) extra.push('LFS');
  const header = repoHeader(repo, rd.remotes, extra);
  const tabs = repoTabs(repo, activeTab, rd.counts, rd.def ?? 'HEAD');
  const pathItems = opts.pathItems ?? defaultPathItems(repo);
  const pb = pathBar(pathItems);
  // One repo frame (header + tabs + PathBar) in the layout tabs slot; the body slot is the pane only.
  const frame = raw(`<div class="repoframe">${header.value}${tabs.value}${pb.value}</div>`);
  return layout(state, title, body, { tabs: frame });
}

/** Segmented tab bar shared by sub-page navigations (insights, branches). */
export function segTabBar(
  items: Array<{ key: string; label: string; href: string }>, active: string, ariaLabel = 'Tabs',
): ReturnType<typeof html> {
  return html`<nav class="tabbar" aria-label="${ariaLabel}">${items.map(
    (it) => html`<a class="seg ${active === it.key ? 'active' : ''}" href="${it.href}">${it.label}</a>`,
  )}</nav>`;
}

export interface RepoPathItemsOptions {
  /** Items before the worktree/git-dir tail (Path, File, Disk state, commands). */
  head?: PathItem[];
  /** Items between the Worktree item and the Git dir item (e.g. Show command). */
  middle?: PathItem[];
  /** Items after the git-dir items (Object, Location, LFS). */
  tail?: PathItem[];
  includeWorktree?: boolean;
  includeGitDir?: boolean;
  includeCommonDir?: boolean;
  /** Text shown on the Git dir item for bare repos / repos with no worktree. */
  gitDirText?: string;
}

/** PathBar items for a repo page, composed from head/middle/tail slots. */
export function repoPathItems(repo: Repo, opts: RepoPathItemsOptions = {}): PathItem[] {
  const items: PathItem[] = [...(opts.head ?? [])];
  const gitDirItem: PathItem = {
    label: 'Git dir',
    path: repo.gitDir,
    ...(opts.gitDirText && (repo.isBare || !repo.worktreePath) ? { text: opts.gitDirText } : {}),
  };
  if (repo.isBare) {
    if (opts.includeGitDir !== false) items.push(gitDirItem);
    items.push(...(opts.tail ?? []));
    return items;
  }
  if (opts.includeWorktree !== false && repo.worktreePath) {
    items.push({ label: 'Worktree', path: repo.worktreePath });
  }
  items.push(...(opts.middle ?? []));
  if (opts.includeGitDir !== false) items.push(gitDirItem);
  if (opts.includeCommonDir && repo.commonDir !== repo.gitDir) {
    items.push({ label: 'Common dir', path: repo.commonDir });
  }
  items.push(...(opts.tail ?? []));
  return items;
}

/** Default PathBar items for repo pages. */
export function defaultPathItems(repo: Repo): PathItem[] {
  return repoPathItems(repo, { includeCommonDir: true });
}

/**
 * Disk badge for a committed path (vs HEAD status or hash compare). Pass the
 * page's precomputed `head` (and `statusEntries`) when available: headInfo
 * spawns a git process, so per-entry callers must thread it through instead
 * of resolving HEAD once per row.
 */
export async function diskBadgeFor(
  repo: Repo, sha: string | null, relPath: string, blobOid: string | null, isDir: boolean,
  statusEntries?: StatusEntry[], head?: HeadState,
): Promise<string | null> {
  if (repo.isBare || !repo.worktreePath) return null;
  const headState = head ?? (await headInfo(repo));
  const sameAsHead = sha !== null && headState.sha !== null && sha === headState.sha;
  if (sameAsHead) {
    const entries = statusEntries ?? (await getStatus(repo));
    const st = statusForPath(entries, relPath);
    if (st) return `${st} on disk`;
    // check untracked dir prefix
    const prefix = entries.find((e) => relPath === e.path || e.path.startsWith(relPath + '/'));
    if (prefix) return `${prefix.state} on disk`;
    return 'clean on disk';
  }
  const { diskState } = await import('../../git/blob');
  const ds = await diskState(repo, blobOid, relPath, isDir);
  return ds;
}

/** Operation banner if any. */
export async function operationBanner(repo: Repo, ref: string | null): Promise<ReturnType<typeof html>> {
  const flags = await repoFlags(repo, ref);
  if (!flags.operation) return html``;
  return banner('warn', html`${flags.operation} — shown from on-disk markers in <code>${join(repo.gitDir, '')}</code>`);
}

/** Human shortened path text. */
export function disp(abs: string): string { return shortenHome(abs); }
