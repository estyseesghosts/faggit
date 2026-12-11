/** Shared page helpers: repo page chrome, resolved ref info, disk badges. */
import type { AppState, Repo } from '../../context';
import { html, raw } from '../html';
import { layout } from '../html';
import { repoHeader, repoTabs, pathBar, banner, type TabCounts } from '../components/common';
import { listBranches, listTags, headInfo, defaultBranch, verifyCommit, verifyObject } from '../../git/refs';
import { listStashes, worktreeList } from '../../git/local';
import { getRemotes, type RemoteInfo } from '../../git/remotes';
import { repoFlags, type RepoFlags } from '../../git/meta';
import { getStatus, statusForPath, type StatusEntry } from '../../git/status';
import { join } from 'node:path';
import { shortenHome } from '../../git/repo';

/** Resolved ref info for a page. */
export interface Resolved {
  refLabel: string;
  sha: string | null;
  isWorktree: boolean;
  isSha: boolean;
}

/** Counts for tab pills. */
export async function tabCounts(state: AppState, repo: Repo): Promise<TabCounts> {
  const cacheKey = `counts:${repo.id}`;
  void state; void cacheKey;
  const branches = await listBranches(repo);
  const tags = await listTags(repo);
  const stashes = repo.isBare ? [] : await listStashes(repo);
  const wts = repo.isBare ? [] : await worktreeList(repo);
  return {
    branches: branches.length, tags: tags.length, stashes: stashes.length,
    worktrees: wts.length > 1 ? wts.length - 1 : (repo.kind === 'worktree' ? 1 : 0),
    nested: repo.children.length,
  };
}

/** Full repo chrome (header + tabs + pathbar) wrapped layout. */
export async function repoLayout(
  state: AppState, repo: Repo, title: string, activeTab: string, body: ReturnType<typeof html>,
  opts: { pathItems?: Array<{ label: string; path?: string; text?: string; badge?: string; badgeHref?: string }>; extraBadges?: string[] } = {},
): Promise<string> {
  const remotes = await getRemotes(repo, state.config.hostMap);
  const def = await defaultBranch(repo);
  const counts = await tabCounts(state, repo);
  const flags = await repoFlags(repo, def);
  const extra: string[] = [...(opts.extraBadges ?? [])];
  if (flags.shallow) extra.push('shallow');
  if (flags.partial) extra.push('partial');
  if (flags.lfs) extra.push('LFS');
  const header = repoHeader(repo, remotes, extra);
  const tabs = repoTabs(repo, activeTab, counts, def ?? 'HEAD');
  const pathItems = opts.pathItems ?? defaultPathItems(repo);
  const pb = pathBar(pathItems);
  // One repo frame (header + tabs + PathBar) in the layout tabs slot; the body slot is the pane only.
  const frame = raw(`<div class="repoframe">${header.value}${tabs.value}${pb.value}</div>`);
  return layout(state, title, body, { tabs: frame });
}

/** Default PathBar items for repo pages. */
export function defaultPathItems(repo: Repo): Array<{ label: string; path?: string; text?: string }> {
  const items: Array<{ label: string; path?: string; text?: string }> = [];
  if (repo.worktreePath) items.push({ label: 'Worktree', path: repo.worktreePath });
  items.push({ label: 'Git dir', path: repo.gitDir });
  if (repo.commonDir !== repo.gitDir) items.push({ label: 'Common dir', path: repo.commonDir });
  if (repo.isBare) items.push({ label: 'Bare git dir', path: repo.gitDir });
  return items;
}

/** Disk badge for a committed path (vs HEAD status or hash compare). */
export async function diskBadgeFor(
  repo: Repo, sha: string | null, relPath: string, blobOid: string | null, isDir: boolean,
  statusEntries?: StatusEntry[],
): Promise<string | null> {
  if (repo.isBare || !repo.worktreePath) return null;
  const head = await headInfo(repo);
  const sameAsHead = sha !== null && head.sha !== null && sha === head.sha;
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
