/** Home page: repo list, filters, heatmap, sparklines. */
import type { AppState, Repo } from '../../context';
import { html, raw, layout } from '../html';
import { matchesIgnore } from '../../config';
import { escapeRepoId, shortenHome } from '../../git/repo';
import { getRemotes } from '../../git/remotes';
import { listBranches, listTags, headInfo, aheadBehind } from '../../git/refs';
import { repoDescription, repoTopicsLicense, repoFlags } from '../../git/meta';
import { computeLanguages, allCommitTimestamps, bucketWeeks } from '../../git/stats';
import { getStatus } from '../../git/status';
import { remoteBadges, kindBadges, copyButton, sparkline } from '../components/common';
import { relTime } from '../time';
import { listCommits } from '../../git/log';
import { join } from 'node:path';
import { fingerprint } from '../../git/repo';
import { approxBytes, isWarmSummaryValue } from '../../cache';

/** Row summary data (cached by fingerprint). */
export interface RepoSummary {
  description: string;
  topics: string[];
  license: string | null;
  language: string | null;
  languageColor: string | null;
  branchCount: number;
  tagCount: number;
  dirty: number;
  ahead: number;
  behind: number;
  updated: number;
  spark: number[];
  sizeBytes: number;
  shallow: boolean;
}

/** Per-repo commit cap for the home heatmap scan. */
const HEATMAP_COMMIT_LIMIT = 10000;

/** Runtime guard for cached summaries (untrusted warm-cache values included). */
function isRepoSummary(value: unknown): value is RepoSummary {
  return isWarmSummaryValue(value);
}

/** Computes (and caches) a repo summary. */
export async function repoSummary(state: AppState, repo: Repo): Promise<RepoSummary> {
  const fp = await fingerprint(state, repo);
  const key = `summary:${repo.id}:${fp}`;
  const cached = state.cache.getValidated(key, isRepoSummary);
  if (cached) return cached;
  const head = await headInfo(repo);
  const ref = head.branch ?? head.sha;
  const branches = await listBranches(repo);
  const tags = await listTags(repo);
  const desc = ref ? await repoDescription(repo, ref) : '';
  const tl = ref ? await repoTopicsLicense(repo, ref) : { topics: [], license: null, homepage: '' };
  let language: string | null = null; let languageColor: string | null = null;
  if (ref) {
    try {
      const langs = await computeLanguages(repo, head.sha ?? ref, { countLines: false });
      const top = langs.bar[0];
      if (top) { language = top.name; languageColor = top.color; }
    } catch { /* ignore */ }
  }
  const status = repo.isBare ? [] : await getStatus(repo);
  let ahead = 0; let behind = 0;
  if (head.branch) {
    const b = branches.find((x) => x.short === head.branch);
    if (b?.upstream) {
      const ab = await aheadBehind(repo, b.upstream, head.branch);
      // aheadBehind(left, right) names counts from the left side:
      // {ahead: left-only, behind: right-only}. Here left=upstream and
      // right=branch, so the branch is ahead by the right-only count.
      ahead = ab.behind; behind = ab.ahead;
    }
  }
  let updated = 0;
  const latest = await listCommits(repo, { ref: '--all', limit: 1, allRefs: true });
  if (latest[0]) updated = latest[0].committerDate;
  const ts = await allCommitTimestamps(repo);
  const spark = bucketWeeks(ts);
  let sizeBytes = 0;
  try {
    const { countObjects } = await import('../../git/meta');
    const co = await countObjects(repo);
    const parseHuman = (s: string | undefined): number => {
      if (!s) return 0;
      const m = /^([\d.]+) (.*)$/.exec(s.trim());
      if (!m) return Number(s) || 0;
      const v = Number(m[1]); const u = m[2];
      const mult: Record<string, number> = { B: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, KB: 1000, MB: 1000 ** 2, GB: 1000 ** 3 };
      return Math.round(v * (mult[u] ?? 1));
    };
    sizeBytes = parseHuman(co['size']) + parseHuman(co['size-pack']);
  } catch { /* ignore */ }
  const flags = await repoFlags(repo, ref);
  const summary: RepoSummary = {
    description: desc, topics: tl.topics, license: tl.license,
    language, languageColor, branchCount: branches.length, tagCount: tags.length,
    dirty: status.length, ahead, behind, updated, spark, sizeBytes, shallow: flags.shallow,
  };
  state.cache.set(key, summary, approxBytes(summary));
  return summary;
}

/** Global gitconfig email for Mine/heatmap. */
export async function globalEmail(): Promise<string> {
  try {
    const home = process.env.HOME ?? '';
    const text = await Bun.file(join(home, '.gitconfig')).text();
    const m = /^\s*email\s*=\s*(.+)$/m.exec(text);
    return m ? m[1].trim() : '';
  } catch { return ''; }
}

/** Heatmap cell SVG. */
function heatmapSvg(days: Map<string, number>): ReturnType<typeof html> {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const start = new Date(today); start.setDate(start.getDate() - 52 * 7 + 1);
  // align start to Sunday
  start.setDate(start.getDate() - start.getDay());
  const cell = 11; const gap = 2;
  let rects = '';
  const max = Math.max(1, ...days.values());
  for (let w = 0; w < 53; w++) {
    for (let d = 0; d < 7; d++) {
      const date = new Date(start); date.setDate(start.getDate() + w * 7 + d);
      if (date > today) continue;
      const key = date.toISOString().slice(0, 10);
      const n = days.get(key) ?? 0;
      const level = n === 0 ? 0 : Math.min(4, Math.ceil((n / max) * 4));
      const colors = ['var(--border)', 'var(--heat1)', 'var(--heat2)', 'var(--heat3)', 'var(--heat4)'];
      rects += `<rect x="${w * (cell + gap)}" y="${d * (cell + gap)}" width="${cell}" height="${cell}" rx="2" fill="${colors[level]}"><title>${key}: ${n} commits</title></rect>`;
    }
  }
  return raw(`<svg class="heatmap" viewBox="0 0 ${53 * (cell + gap)} ${7 * (cell + gap)}" role="img" aria-label="Contribution heatmap">${rects}</svg>`);
}

/** Home filter predicate. */
export function repoMatchesFilter(state: AppState, repo: Repo, summary: RepoSummary, filter: string, remotesCount: number): boolean {
  // Note: the 'mine' filter is not decided here (it needs an async author
  // check); homePage handles it before delegating to this predicate.
  switch (filter) {
    case 'remote': return remotesCount > 0;
    case 'local': return remotesCount === 0;
    case 'dirty': return summary.dirty > 0;
    case 'aheadbehind': return summary.ahead > 0 || summary.behind > 0;
    case 'nested': return repo.children.length > 0;
    case 'submodules': return repo.children.some((c) => state.byId.get(c)?.kind === 'submodule' || state.byId.get(c)?.relation === 'submodule');
    case 'worktrees': return repo.children.some((c) => state.byId.get(c)?.relation === 'worktree') || repo.kind === 'worktree';
    case 'bare': return repo.isBare;
    case 'shallow': return summary.shallow;
    case 'archived': return state.config.archived.some((g) => matchesIgnore(repo.name, repo.id, [g]));
    default: return true;
  }
}

/** Row for the home repo list: repo plus its summary and remotes. */
interface HomeRow {
  repo: Repo;
  summary: RepoSummary;
  remotes: number;
  remotesList: Awaited<ReturnType<typeof getRemotes>>;
}

/** Inputs for renderHomeFilters. */
interface HomeFiltersInput {
  state: AppState;
  rows: HomeRow[];
  filter: string;
  q: string;
  sort: string;
  view: string;
  mineRepoIds: Set<string>;
}

/** Inputs for renderHomeToolbar. */
interface HomeToolbarInput {
  filter: string;
  q: string;
  sort: string;
  view: string;
}

/** Inputs for renderRepoList. */
interface RepoListInput {
  state: AppState;
  filtered: HomeRow[];
  view: string;
  sortFn: (a: HomeRow, b: HomeRow) => number;
}

/** Loads each repo's summary and remotes (progressive in spirit; computed now, cached). */
async function loadHomeRows(state: AppState): Promise<HomeRow[]> {
  return Promise.all(
    state.repos.map(async (repo) => {
      const summary = await repoSummary(state, repo);
      const remotesList = await getRemotes(repo, state.config.hostMap);
      return { repo, summary, remotes: remotesList.length, remotesList };
    }),
  );
}

/**
 * Cheap mine-check, computed once per repo and reused by the filter and
 * the sidebar count: any commit by (the first of) my emails across all refs.
 */
async function computeMineRepoIds(rows: HomeRow[], mineSet: Set<string>): Promise<Set<string>> {
  const mineRepoIds = new Set<string>();
  if (mineSet.size > 0) {
    let firstEmail = '';
    for (const email of mineSet) { firstEmail = email; break; }
    for (const r of rows) {
      const mine = await listCommits(r.repo, { ref: '--all', limit: 50, allRefs: true, author: firstEmail }).catch(() => []);
      if (mine.length > 0) mineRepoIds.add(r.repo.id);
    }
  }
  return mineRepoIds;
}

/** Whether a repo matches any configured archived pattern. */
function isArchivedRepo(state: AppState, repo: Repo): boolean {
  return state.config.archived.some((g) => matchesIgnore(repo.name, repo.id, [g]));
}

/** Applies the active filter and search query, expanding to parents of matches. */
function filterHomeRows(
  state: AppState, rows: HomeRow[], filter: string, q: string, mineRepoIds: Set<string>,
): HomeRow[] {
  const filterRow = (r: HomeRow): boolean => {
    if (filter === 'mine') return mineRepoIds.has(r.repo.id);
    if (filter === 'archived') return isArchivedRepo(state, r.repo);
    return repoMatchesFilter(state, r.repo, r.summary, filter, r.remotes);
  };
  let filtered = rows;
  if (filter !== 'all') {
    const keep = new Set<string>();
    for (const r of rows) if (filterRow(r)) keep.add(r.repo.id);
    // expand parents of matching children
    for (const r of rows) {
      let p = r.repo.parentId;
      while (p) { if (keep.has(r.repo.id)) keep.add(p); p = state.byId.get(p)?.parentId ?? null; }
    }
    filtered = rows.filter((r) => keep.has(r.repo.id));
  }
  if (q) {
    const ql = q.toLowerCase();
    const keep = new Set<string>();
    for (const r of rows) {
      const hay = `${r.repo.id} ${r.repo.name} ${r.summary.description} ${r.summary.topics.join(' ')} ${r.remotesList.map((x) => x.redactedFetch).join(' ')}`.toLowerCase();
      if (hay.includes(ql)) {
        keep.add(r.repo.id);
        let p = r.repo.parentId;
        while (p) { keep.add(p); p = state.byId.get(p)?.parentId ?? null; }
      }
    }
    filtered = filtered.filter((r) => keep.has(r.repo.id));
  }
  return filtered;
}

/** Comparator for the selected home sort order. */
function homeRowComparator(sort: string): (a: HomeRow, b: HomeRow) => number {
  return (a, b) => {
    switch (sort) {
      case 'name': return a.repo.id.localeCompare(b.repo.id);
      case 'size': return b.summary.sizeBytes - a.summary.sizeBytes;
      case 'fetched': {
        const fetchedAt = (r: HomeRow): number =>
          Math.max(0, ...r.remotesList.map((x) => x.lastFetch ?? 0));
        return fetchedAt(b) - fetchedAt(a);
      }
      default: return b.summary.updated - a.summary.updated;
    }
  };
}

/** Heatmap data: my commits by me across all repos last year, bucketed by day. */
async function loadHeatDays(state: AppState, mineSet: Set<string>): Promise<Map<string, number>> {
  const heatDays = new Map<string, number>();
  if (mineSet.size > 0) {
    const perRepo = await Promise.all(state.repos.map(async (repo) => {
      const commits = await listCommits(repo, { ref: '--all', limit: HEATMAP_COMMIT_LIMIT, allRefs: true, since: '1.year.ago' }).catch(() => []);
      return commits
        .filter((c) => mineSet.has(c.authorEmail.toLowerCase()))
        .map((c) => new Date(c.committerDate * 1000).toISOString().slice(0, 10));
    }));
    for (const days of perRepo) for (const key of days) heatDays.set(key, (heatDays.get(key) ?? 0) + 1);
  }
  return heatDays;
}

/** Heatmap section, or empty when there is no activity to show. */
function heatmapSection(heatDays: Map<string, number>): ReturnType<typeof html> | string {
  return heatDays.size > 0 ? html`<section class="heatmapwrap"><h2>Contributions in the last year</h2><div class="heat-scroll">${heatmapSvg(heatDays)}</div><p class="muted small">Days are links to the global activity feed for that date.</p></section>` : '';
}

/** Sidebar filter nav with per-filter counts (mine reuses mineRepoIds). */
function renderHomeFilters({ state, rows, filter, q, sort, view, mineRepoIds }: HomeFiltersInput): ReturnType<typeof html> {
  const countFor = (f: string): number =>
    f === 'all' ? rows.length
      : f === 'mine' ? mineRepoIds.size
      : rows.filter((r) => repoMatchesFilter(state, r.repo, r.summary, f, r.remotes)).length;
  const filterLink = (f: string, label: string): ReturnType<typeof html> =>
    html`<a class="filterlink ${filter === f ? 'active' : ''}" href="/?filter=${f}${q ? `&q=${encodeURIComponent(q)}` : ''}${sort ? `&sort=${sort}` : ''}${view ? `&view=${view}` : ''}"><span>${label}</span><span class="filtercount">${countFor(f)}</span></a>`;
  return html`<nav class="sidefilters" aria-label="Repository filters">
<h3>Scope</h3>
${filterLink('all', 'All')}
${filterLink('mine', 'Mine')}
${filterLink('remote', 'Has remote')}
${filterLink('local', 'Local only')}
<h3>State</h3>
${filterLink('dirty', 'Dirty')}
${filterLink('aheadbehind', 'Ahead/behind upstream')}
${filterLink('bare', 'Bare')}
${filterLink('shallow', 'Shallow')}
${filterLink('archived', 'Archived')}
<h3>Structure</h3>
${filterLink('nested', 'Has nested')}
${filterLink('submodules', 'Has submodules')}
${filterLink('worktrees', 'Has worktrees')}
</nav>`;
}

/** Search / sort / view toolbar above the repo list. */
function renderHomeToolbar({ filter, q, sort, view }: HomeToolbarInput): ReturnType<typeof html> {
  return html`<form class="toolbar" method="get" action="/">
<input type="hidden" name="filter" value="${filter}">
<label class="field grow"><span>Search:</span><input name="q" type="search" value="${q}" placeholder="Name, description, topics, remotes…" aria-label="Search repositories"></label>
<label class="field"><span>Sort:</span><select name="sort" aria-label="Sort">
<option value="updated" ${sort === 'updated' ? 'selected' : ''}>Last committed</option>
<option value="name" ${sort === 'name' ? 'selected' : ''}>Name</option>
<option value="size" ${sort === 'size' ? 'selected' : ''}>Disk size</option>
<option value="fetched" ${sort === 'fetched' ? 'selected' : ''}>Recently fetched</option>
</select></label>
<label class="field"><span>View:</span><select name="view" aria-label="View">
<option value="list" ${view === 'list' ? 'selected' : ''}>List</option>
<option value="compact" ${view === 'compact' ? 'selected' : ''}>Compact</option>
<option value="grouped" ${view === 'grouped' ? 'selected' : ''}>Grouped by folder</option>
</select></label>
<span class="toolsep" aria-hidden="true"></span>
<button type="button" data-pane-toggle="home-layout:no-source" aria-expanded="true">Filters</button>
<span class="spanauto"><button type="submit">Apply</button></span>
</form>`;
}

/** One repo table row (compact or full layout). */
function renderRepoRow(state: AppState, r: HomeRow, view: string, indent = 0): ReturnType<typeof html> {
  const { repo, summary } = r;
  const href = repo.hasDashSegment ? `/_/repo?path=${encodeURIComponent(repo.worktreePath ?? repo.gitDir)}` : `/${escapeRepoId(repo.id)}`;
  const pathDisplay = shortenHome(repo.worktreePath ?? repo.gitDir);
  const children = repo.children;
  const childCount = children.length;
  const disclosure = childCount > 0 ? html`<details class="groupdisclosure"><summary>${childCount} related (${children.map((c) => state.byId.get(c)?.relation ?? 'nested').filter((v, i, a) => a.indexOf(v) === i).join(', ')})</summary></details>` : '';
  if (view === 'compact') {
    return html`<tr class="reporow compact-row"><td>${kindBadges(repo)} <a href="${href}"><strong>${escapeRepoId(repo.id)}</strong></a></td><td>${summary.language ?? '—'}</td><td>${summary.updated ? `<time datetime="${new Date(summary.updated * 1000).toISOString()}">${relTime(summary.updated)}</time>` : '—'}</td><td><code>${pathDisplay}</code> ${copyButton(repo.worktreePath ?? repo.gitDir, '')}</td></tr>`;
  }
  return html`<tr class="reporow" data-repo-row="${escapeRepoId(repo.id)}">
<td class="reponame ${indent ? 'indent' : ''}">
${childCount > 0 ? html`<details class="grouptoggle"><summary title="Toggle related repositories">▸ ${childCount} related</summary></details>` : ''}
<a href="${href}"><strong>${repo.name}</strong></a> <span class="muted">/ ${repo.id}</span> ${kindBadges(repo)}
<div class="small muted">${remoteBadges(r.remotesList)}</div>
${summary.description ? html`<div class="repodesc">${summary.description}</div>` : ''}
${summary.topics.length ? html`<div class="topics">${summary.topics.map((t) => html`<span class="chip">${t}</span>`)}</div>` : ''}
${disclosure}
</td>
<td class="small muted">
${summary.language ? html`<span class="langdotwrap"><svg width="10" height="10" viewBox="0 0 10 10"><circle cx="5" cy="5" r="5" fill="${summary.languageColor ?? '#999'}"/></svg> ${summary.language}</span> · ` : ''}
${summary.license ? html`${summary.license} · ` : ''}
${summary.branchCount} branches · ${summary.tagCount} tags
${summary.dirty ? html`<br><span class="dirtydot">● ${summary.dirty} changed</span>` : ''}
${summary.ahead || summary.behind ? html` · ↑${summary.ahead} ↓${summary.behind}` : ''}
${summary.updated ? html`<br>Updated <time datetime="${new Date(summary.updated * 1000).toISOString()}">${relTime(summary.updated)}</time>` : ''}
</td>
<td class="small"><code title="${repo.worktreePath ?? repo.gitDir}">${pathDisplay}</code> ${copyButton(repo.worktreePath ?? repo.gitDir, '')}</td>
<td class="sparkcell">${sparkline(summary.spark, repo.id)}</td>
</tr>`;
}

/** Repo table/list body: grouped by folder, or parents before their children. */
function renderRepoList({ state, filtered, view, sortFn }: RepoListInput): ReturnType<typeof html> {
  const listHead = view === 'compact'
    ? html`<thead><tr><th>Repository</th><th>Language</th><th>Updated</th><th>Path</th></tr></thead>`
    : html`<thead><tr><th>Repository</th><th>Details</th><th>Path</th><th>Activity, 52 weeks</th></tr></thead>`;
  let listBody: ReturnType<typeof html>;
  if (view === 'grouped') {
    const byFolder = new Map<string, HomeRow[]>();
    for (const r of filtered) {
      const folder = r.repo.id.includes('/') ? r.repo.id.split('/').slice(0, -1).join('/') : '(root)';
      const list = byFolder.get(folder) ?? []; list.push(r); byFolder.set(folder, list);
    }
    const sections = [...byFolder.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([folder, list]) =>
      html`<details open class="foldergroup"><summary><strong>${folder}</strong> <span class="muted">(${list.length})</span></summary><table class="repotable">${listHead}<tbody>${list.map((r) => renderRepoRow(state, r, view))}</tbody></table></details>`);
    listBody = html`<div>${sections}</div>`;
  } else {
    const roots = filtered.filter((r) => !r.repo.parentId || !filtered.some((x) => x.repo.id === r.repo.parentId));
    const ordered: HomeRow[] = [];
    const visited = new Set<string>();
    const walk = (r: HomeRow): void => {
      if (visited.has(r.repo.id)) return;
      visited.add(r.repo.id); ordered.push(r);
      const kids = filtered.filter((x) => x.repo.parentId === r.repo.id).sort(sortFn);
      for (const k of kids) walk(k);
    };
    for (const r of roots.sort(sortFn)) walk(r);
    for (const r of filtered) if (!visited.has(r.repo.id)) ordered.push(r);
    const tableRows = ordered.map((r) => {
      const depth = r.repo.parentId && ordered.some((x) => x.repo.id === r.repo.parentId) ? 1 : 0;
      return renderRepoRow(state, r, view, depth);
    });
    listBody = html`<table class="repotable">${listHead}<tbody>${tableRows}</tbody></table>`;
    if (filtered.length === 0) listBody = html`<div class="box muted">No repositories match.</div>${listBody}`;
  }
  return listBody;
}

/** Page head: repo count, scan root, and rescan form. */
function renderHomeHeader(state: AppState): ReturnType<typeof html> {
  return html`<div class="homehead">
<h1>${state.repos.length} repositories</h1>
<div class="muted">in <code title="${state.config.root}">${shortenHome(state.config.root)}</code> ${copyButton(state.config.root)} · Last scan <time datetime="${state.lastScan.toISOString()}">${relTime(Math.floor(state.lastScan.getTime() / 1000))}</time></div>
<form method="post" action="/_/rescan?back=/" class="rescanform"><button type="submit" class="btn">Rescan</button></form>
</div>`;
}

/** Renders home. */
export async function homePage(state: AppState, params: URLSearchParams): Promise<string> {
  const q = params.get('q') ?? '';
  const filter = params.get('filter') ?? 'all';
  const sort = params.get('sort') ?? 'updated';
  const view = params.get('view') ?? 'list';
  const emails = state.meEmails;
  // Summaries (progressive in spirit; computed now, cached).
  const rows = await loadHomeRows(state);
  const mineSet = new Set(emails.map((e) => e.toLowerCase()));
  const mineRepoIds = await computeMineRepoIds(rows, mineSet);
  const filtered = filterHomeRows(state, rows, filter, q, mineRepoIds);
  const sortFn = homeRowComparator(sort);
  filtered.sort(sortFn);
  // Heatmap: commits by me across all repos last year.
  const heatDays = await loadHeatDays(state, mineSet);
  const heat = heatmapSection(heatDays);
  const filters = renderHomeFilters({ state, rows, filter, q, sort, view, mineRepoIds });
  const toolbar = renderHomeToolbar({ filter, q, sort, view });
  const listBody = renderRepoList({ state, filtered, view, sortFn });
  const body = html`
${renderHomeHeader(state)}
${heat}
<div class="homelayout" id="home-layout" data-panes>
<aside class="homeside"><h2>Filters</h2>${filters}</aside>
<div class="homemain">${toolbar}${listBody}</div>
</div>`;
  return layout(state, 'Repositories', body);
}
