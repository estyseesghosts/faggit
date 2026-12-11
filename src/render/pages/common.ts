/** Shared page helpers: repo page chrome, resolved ref info, disk badges. */
import { isJjRepo, type AppState, type Repo } from '../../context';
import { html, raw, icon, type Html } from '../html';
import { layout } from '../html';
import {
  repoHeader, repoTabs, pathBar, banner, refSelector, encodeRef,
  type PathItem, type TabCounts,
} from '../components/common';
import { jjAvailable } from '../../jj/exec';
import {
  jjHead, jjBookmarks, jjWorkspaces, jjOpLog,
  type JjBookmark, type JjWorkspace,
} from '../../jj/meta';
import { listBranches, listTags, headInfo, defaultBranch, type HeadState } from '../../git/refs';
import { listStashes, worktreeList } from '../../git/local';
import { getRemotes, type RemoteInfo } from '../../git/remotes';
import { repoFlags, type RepoFlags } from '../../git/meta';
import { getStatus, statusForPath, type StatusEntry } from '../../git/status';
import { approxBytes } from '../../cache';
import { join } from 'node:path';
import { fingerprint, shortenHome, escapeRepoId } from '../../git/repo';

/** Resolved ref info for a page. */
export interface Resolved {
  refLabel: string;
  sha: string | null;
  isWorktree: boolean;
  isSha: boolean;
}

/** jj working-copy data for a jj repo: @/@- commits, op id, bookmarks, workspaces. */
export interface JjRefData {
  workingCopy: string;
  parent: string;
  opId: string;
  bookmarks: JjBookmark[];
  workspaces: JjWorkspace[];
  workspaceName: string;
}

/** Per-repo data shared by every repo page: refs, remotes, flags, tab counts. */
export interface RefData {
  branches: Awaited<ReturnType<typeof listBranches>>;
  tags: Awaited<ReturnType<typeof listTags>>;
  remotes: RemoteInfo[];
  def: string | null;
  counts: TabCounts;
  flags: RepoFlags;
  jj?: JjRefData;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isJjRefData(value: unknown): value is JjRefData {
  if (!isRecord(value)) return false;
  return typeof value['workingCopy'] === 'string'
    && typeof value['parent'] === 'string'
    && typeof value['opId'] === 'string'
    && typeof value['workspaceName'] === 'string'
    && Array.isArray(value['bookmarks'])
    && Array.isArray(value['workspaces']);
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
  if (value['jj'] !== undefined && !isJjRefData(value['jj'])) return false;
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
  if (cached && !(isJjRepo(repo) && repo.jj && !cached.jj)) return cached;
  const [branches, tags, remotes, gitDef] = await Promise.all([
    listBranches(repo),
    listTags(repo),
    getRemotes(repo, state.config.hostMap),
    defaultBranch(repo),
  ]);
  let def: string | null = gitDef;
  let jj: JjRefData | undefined;
  let bookmarksCount: number | undefined;
  let extraWorkspaces: number | undefined;
  if (isJjRepo(repo) && repo.jj) {
    const jjInfo = repo.jj;
    try {
      const [head, bookmarks, workspaces, ops] = await Promise.all([
        jjHead(repo),
        jjBookmarks(repo),
        jjWorkspaces(repo),
        jjOpLog(repo, 1).catch(() => []),
      ]);
      if (head && head.commitId) {
        const currentWs = workspaces.find((w) => w.root === jjInfo.root)
          ?? (repo.worktreePath ? workspaces.find((w) => w.root === repo.worktreePath) : undefined)
          ?? workspaces.find((w) => w.commitId === head.commitId);
        jj = {
          workingCopy: head.commitId,
          parent: head.parentCommitId ?? '',
          opId: ops[0]?.id ?? '',
          bookmarks,
          workspaces,
          workspaceName: currentWs?.name ?? 'default',
        };
        def = head.commitId;
        bookmarksCount = bookmarks.filter((b) => b.remote === null).length;
        extraWorkspaces = currentWs
          ? workspaces.filter((w) => w !== currentWs).length
          : Math.max(0, workspaces.length - 1);
      }
    } catch {
      jj = undefined;
    }
  }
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
      ...(bookmarksCount !== undefined ? { bookmarks: bookmarksCount } : {}),
      ...(extraWorkspaces !== undefined ? { workspaces: extraWorkspaces } : {}),
    },
    flags,
    ...(jj ? { jj } : {}),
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
  let jjWarning: ReturnType<typeof html> = html``;
  if (repo.jj) {
    try {
      if ((await jjAvailable()) === null) {
        jjWarning = banner('warn', html`jj binary not found - showing the git view of this repository.`);
      }
    } catch { /* keep the git view without a banner */ }
  }
  // One repo frame (header + tabs + PathBar) in the layout tabs slot; the body slot is the pane only.
  const frame = raw(`<div class="repoframe">${header.value}${tabs.value}${jjWarning.value}${pb.value}</div>`);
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
  const jjDirItem: PathItem | null = repo.jj ? { label: 'JJ dir', path: join(repo.jj.root, '.jj') } : null;
  if (repo.isBare) {
    if (opts.includeGitDir !== false) items.push(gitDirItem);
    if (jjDirItem) items.push(jjDirItem);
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
  if (jjDirItem) items.push(jjDirItem);
  items.push(...(opts.tail ?? []));
  return items;
}

/** Default PathBar items for repo pages. */
export function defaultPathItems(repo: Repo): PathItem[] {
  return repoPathItems(repo, { includeCommonDir: true });
}

/** Display label for a ref: `@`/`@-`/`Working tree` for jj working-copy refs. */
export function refDisplay(repo: Repo, rd: RefData, current: string): string {
  if (current === ':worktree') return 'Working tree';
  if (isJjRepo(repo) && rd.jj) {
    if (current === '@' || current === '@-') return current;
    if (rd.jj.workingCopy && current === rd.jj.workingCopy) return '@';
    if (rd.jj.parent && current === rd.jj.parent) return '@-';
  }
  return current;
}

/** Ref selector: jj-aware choices for jj repos, branches+tags for git repos. */
export function refSelectorFor(repo: Repo, rd: RefData, current: string, view: string): Html {
  if (!isJjRepo(repo) || !rd.jj || !rd.jj.workingCopy) {
    const refs = [...rd.branches.map((b) => b.short), ...rd.tags.map((t) => t.short)];
    const extras = repo.isBare ? [] : [{ label: 'Working tree', value: ':worktree' }];
    return refSelector(repo.id, current, refs, extras, view);
  }
  const jj = rd.jj;
  const base = `/${escapeRepoId(repo.id)}`;
  const display = refDisplay(repo, rd, current);
  const item = (value: string, text: string): Html =>
    html`<a class="refitem ${refDisplay(repo, rd, value) === display && (value === current || display === '@' || display === '@-' || display === 'Working tree' || value === display) ? 'current' : ''}"
href="${base}/-/${view}/${encodeRef(value)}">${text}</a>`;
  const bookmarkNames = [...new Set(jj.bookmarks.filter((b) => b.remote === null).map((b) => b.name))];
  return html`<details class="refselector">
<summary class="btn">${icon('branch')} ${display} ${icon('chevron-down')}</summary>
<div class="refmenu">
<input type="search" class="reffilter" placeholder="Filter refs…" data-ref-filter
aria-label="Filter refs">
<div class="reflist">
${item(jj.workingCopy, 'Working copy (@)')}
${jj.parent ? item(jj.parent, 'Parent (@-)') : ''}
${repo.isBare ? '' : item(':worktree', 'Working tree')}
${bookmarkNames.map((n) => item(n, n))}
${rd.tags.map((t) => item(t.short, t.short))}
</div>
</div>
</details>`;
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
