/** Branches and Tags pages. */
import type { AppState, Repo } from '../../context';
import { html, raw, escapeHtml } from '../html';
import { repoLayout } from './common';
import { listBranches, listTags, listRemotesRefs, defaultBranch, verifyCommit, refStoragePath, headInfo, listRefs } from '../../git/refs';
import { listCommits, countCommits } from '../../git/log';
import { getRemotes, webUrls } from '../../git/remotes';
import { relTime, shortSha, fmtDate } from '../time';
import { escapeRepoId, shortenHome } from '../../git/repo';
import { encPath } from './repo';
import { encodeRef, copyButton, avatar } from '../components/common';
import { diffTree } from '../../git/diff';
import { renderMarkdown } from '../markdown';
import { runGit } from '../../git/exec';
import { targetOf } from '../../git/repo';
import { worktreeList } from '../../git/local';

function parseAheadBehind(ab: string): { ahead: number; behind: number } | null {
  const m = /^(\d+) (\d+)$/.exec(ab.trim());
  if (!m) return null;
  return { ahead: Number(m[1]), behind: Number(m[2]) };
}

/** Branches page. */
export async function branchesPage(state: AppState, repo: Repo, params: URLSearchParams): Promise<string> {
  const base = `/${escapeRepoId(repo.id)}`;
  const tab = params.get('tab') ?? 'overview';
  const q = (params.get('q') ?? '').toLowerCase();
  const def = await defaultBranch(repo);
  const head = await headInfo(repo);
  const branches = await listBranches(repo);
  const remotesRefs = await listRemotesRefs(repo);
  const remotes = await getRemotes(repo, state.config.hostMap);
  const wts = await worktreeList(repo).catch(() => []);
  const wtByBranch = new Map<string, string>();
  for (const w of wts) if (w.branch) wtByBranch.set(w.branch.replace(/^refs\/heads\//, ''), w.path);
  const now = Date.now() / 1000;
  const you = new Set(state.meEmails.map((e) => e.toLowerCase()));
  let mineBranches = new Set<string>();
  if (you.size > 0) {
    for (const b of branches) {
      const commits = await listCommits(repo, { ref: b.short, limit: 20 }).catch(() => []);
      if (commits.some((c) => you.has(c.authorEmail.toLowerCase()))) mineBranches.add(b.short);
    }
  }
  let mergedSet = new Set<string>();
  if (def) {
    const r = await runGit(targetOf(repo), ['for-each-ref', '--merged', def, '--format=%(refname)', 'refs/heads']);
    if (r.ok) mergedSet = new Set(r.text.split('\n').map((s) => s.trim()).filter(Boolean));
  }
  const filteredBranches = branches.filter((b) => !q || b.short.toLowerCase().includes(q));
  const categorized = (b: (typeof branches)[number]): string[] => {
    const cats: string[] = [];
    if (b.short === def) cats.push('default');
    if (b.committerdate && now - b.committerdate < 90 * 86400) cats.push('active');
    else cats.push('stale');
    if (mineBranches.has(b.short)) cats.push('yours');
    return cats;
  };
  let shown = filteredBranches;
  if (tab === 'yours') shown = filteredBranches.filter((b) => mineBranches.has(b.short));
  else if (tab === 'active') shown = filteredBranches.filter((b) => b.committerdate && now - b.committerdate < 90 * 86400);
  else if (tab === 'stale') shown = filteredBranches.filter((b) => !b.committerdate || now - b.committerdate >= 90 * 86400);
  else if (tab === 'overview') {
    const defB = filteredBranches.filter((b) => b.short === def);
    const recent = [...filteredBranches].sort((a, b) => b.committerdate - a.committerdate).filter((b) => b.short !== def).slice(0, 5);
    const yours = filteredBranches.filter((b) => mineBranches.has(b.short) && b.short !== def && !recent.includes(b)).slice(0, 5);
    shown = [...defB, ...recent, ...yours];
  }
  const rows: Array<ReturnType<typeof html>> = [];
  for (const b of shown) {
    const abDefault = b.short === def ? { ahead: 0, behind: 0 } : parseAheadBehind(b.aheadBehind);
    const upstream = b.upstream;
    let abUp: string | null = null;
    if (upstream) {
      const { aheadBehind } = await import('../../git/refs');
      const upShort = upstream.replace(/^refs\/remotes\//, '');
      const ab = await aheadBehind(repo, upstream, b.short);
      abUp = `↑${ab.behind} ↓${ab.ahead}`;
      void upShort;
    }
    const storage = await refStoragePath(repo, b.fullRef);
    const checkedOut = head.branch === b.short;
    const wtPath = wtByBranch.get(b.short);
    const isMerged = def && b.short !== def && mergedSet.has(b.fullRef);
    const r0 = remotes.find((r) => r.webBase) ?? null;
    const remoteTree = r0 ? webUrls(r0.webType, r0.webBase, 'tree', { ref: b.short }) : null;
    rows.push(html`<tr class="tablerow">
<td><a href="${base}/-/tree/${encodeRef(b.short)}/"><strong>${b.short}</strong></a>
${b.short === def ? html` <span class="badge">default</span>` : ''}
${checkedOut ? html` <span class="badge">checked out</span>` : ''}
${wtPath ? html`<div class="small muted">worktree <code>${shortenHome(wtPath)}</code> ${copyButton(wtPath, '')}</div>` : ''}
${isMerged ? html` <span class="badge merged">merged</span>` : ''}
</td>
<td>${avatar(b.authorEmail, b.authorName, 18)} ${b.subject} <span class="muted small">${b.authorName} · <time datetime="${new Date(b.committerdate * 1000).toISOString()}">${relTime(b.committerdate)}</time></span></td>
<td>${abDefault ? html`<span class="abbar" title="ahead ${abDefault.ahead}, behind ${abDefault.behind}">↑${abDefault.ahead} ↓${abDefault.behind}</span>` : '—'}</td>
<td>${upstream ? html`<code class="small">${upstream.replace(/^refs\/remotes\//, '')}</code> ${abUp ?? ''}` : '—'}</td>
<td class="small"><code title="${storage}">${shortenHome(storage)}</code> ${copyButton(storage, '')}
<div><a href="${base}/-/compare/${encodeURIComponent(def ?? 'HEAD')}...${encodeURIComponent(b.short)}">compare</a>${remoteTree ? html` · <a href="${remoteTree}">view on remote</a>` : ''}</div></td>
</tr>`);
    void categorized;
  }
  const tabLink = (t: string, label: string): ReturnType<typeof html> => html`<a class="seg ${tab === t ? 'active' : ''}" href="${base}/-/branches?tab=${t}">${label}</a>`;
  let bodyContent: ReturnType<typeof html>;
  if (tab === 'remote') {
    const byRemote = new Map<string, typeof remotesRefs>();
    for (const r of remotesRefs) {
      const remoteName = r.short.split('/')[0];
      const list = byRemote.get(remoteName) ?? []; list.push(r); byRemote.set(remoteName, list);
    }
    bodyContent = html`${[...byRemote.entries()].map(([name, list]) => html`<section class="panesection"><h3>${name}</h3><table class="datatable"><tbody>${list.map((r) => html`<tr><td><a href="${base}/-/tree/${encodeRef(r.short)}/">${r.short}</a> ${r.short.endsWith('/HEAD') ? '<span class="badge">remote HEAD</span>' : ''}</td><td>${r.subject}</td><td>${relTime(r.committerdate)}</td></tr>`)}</tbody></table></section>`)}`;
  } else {
    bodyContent = html`<table class="datatable"><thead><tr><th>Branch</th><th>Last commit</th><th>vs default</th><th>Upstream</th><th>Ref storage</th></tr></thead><tbody>${rows.length ? rows : html`<tr><td colspan="5" class="muted">No branches.</td></tr>`}</tbody></table>`;
  }
  const body = html`
<div class="pagehead"><h1>Branches</h1></div>
<div class="tabbar">${tabLink('overview', 'Overview')}${tabLink('yours', 'Yours')}${tabLink('active', 'Active')}${tabLink('stale', 'Stale')}${tabLink('all', 'All')}${tabLink('remote', 'Remote')}</div>
<form method="get" class="toolbar"><input type="hidden" name="tab" value="${tab}"><label class="field"><span>Search:</span><input name="q" value="${escapeHtml(q)}" placeholder="Branch name…" aria-label="Search branches"></label><button type="submit">Search</button></form>
${bodyContent}`;
  return repoLayout(state, repo, 'Branches', 'branches', body);
}

/** Sort tags version-aware descending by creatordate. */
function sortTags(tags: Awaited<ReturnType<typeof listTags>>): typeof tags {
  return [...tags].sort((a, b) => b.creatordate - a.creatordate);
}

/** Tags page. */
export async function tagsPage(state: AppState, repo: Repo, params: URLSearchParams): Promise<string> {
  const base = `/${escapeRepoId(repo.id)}`;
  const q = (params.get('q') ?? '').toLowerCase();
  const all = sortTags(await listTags(repo));
  const tags = all.filter((t) => !q || t.short.toLowerCase().includes(q));
  const rows = tags.map((t) => {
    const annotated = t.type === 'tag';
    const target = t.peeled || t.objectname;
    const sig = annotated ? '' : '';
    void sig;
    return html`<tr class="tablerow">
<td><a href="${base}/-/tags/${encodeRef(t.short)}"><strong>${t.short}</strong></a> <span class="badge">${annotated ? 'annotated' : 'lightweight'}</span></td>
<td>${t.authorName} <span class="muted small">${fmtDate(t.creatordate)} (${relTime(t.creatordate)})</span></td>
<td>${t.subject}</td>
<td><code>${shortSha(target)}</code></td>
<td class="small"><a href="${base}/-/archive/${encodeRef(t.short)}.tar.gz">.tar.gz</a> · <a href="${base}/-/archive/${encodeRef(t.short)}.zip">.zip</a></td>
</tr>`;
  });
  const body = html`
<div class="pagehead"><h1>Tags</h1></div>
<form method="get" class="toolbar"><label class="field"><span>Search:</span><input name="q" value="${escapeHtml(q)}" placeholder="Tag name…" aria-label="Search tags"></label><button type="submit">Search</button></form>
<table class="datatable"><thead><tr><th>Tag</th><th>Tagger / date</th><th>Message</th><th>Target</th><th>Downloads</th></tr></thead><tbody>${rows.length ? rows : html`<tr><td colspan="5" class="muted">No tags.</td></tr>`}</tbody></table>`;
  return repoLayout(state, repo, 'Tags', 'tags', body);
}

/** version-aware previous tag. */
export function previousTag(tags: string[], current: string): string | null {
  const sorted = [...tags].sort((a, b) => {
    const pa = a.replace(/^v/, '').split(/[.-]/).map((x) => Number(x) || 0);
    const pb = b.replace(/^v/, '').split(/[.-]/).map((x) => Number(x) || 0);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (pb[i] ?? 0) - (pa[i] ?? 0);
      if (d !== 0) return d;
    }
    return b.localeCompare(a);
  });
  const idx = sorted.indexOf(current);
  return idx >= 0 && idx + 1 < sorted.length ? sorted[idx + 1] : null;
}

/** Tag detail page. */
export async function tagDetailPage(state: AppState, repo: Repo, name: string): Promise<string> {
  const base = `/${escapeRepoId(repo.id)}`;
  const tags = await listTags(repo);
  const tag = tags.find((t) => t.short === name);
  if (!tag) return repoLayout(state, repo, 'Tag', 'tags', html`<div class="box muted">Tag not found: ${escapeHtml(name)}</div>`);
  const targetSha = tag.peeled || tag.objectname;
  let message = '';
  if (tag.type === 'tag') {
    const r = await runGit(targetOf(repo), ['show', '--format=%B', '-s', tag.fullRef]);
    message = r.ok ? r.text.trim() : tag.subject;
  }
  const commits = targetSha ? await listCommits(repo, { ref: targetSha, limit: 1 }).catch(() => []) : [];
  const prev = previousTag(tags.map((t) => t.short), name);
  let sinceCommits: Awaited<ReturnType<typeof listCommits>> = [];
  if (prev) {
    const prevTag = tags.find((t) => t.short === prev);
    if (prevTag) sinceCommits = await listCommits(repo, { ref: `${prevTag.peeled || prevTag.objectname}..${targetSha}`, limit: 200 }).catch(() => []);
  }
  const body = html`
<div class="pagehead"><h1>${tag.short}</h1> <span class="badge">${tag.type === 'tag' ? 'annotated' : 'lightweight'}</span></div>
<div class="panelead">
<div class="muted small">${tag.authorName} · ${fmtDate(tag.creatordate)} · target <code>${shortSha(targetSha)}</code></div>
${message ? html`<div class="md">${raw(renderMarkdown(message))}</div>` : ''}
<div><a href="${base}/-/commit/${targetSha}">Target commit${commits[0] ? `: ${commits[0].subject}` : ''}</a></div>
<div class="small"><a href="${base}/-/archive/${encodeRef(name)}.tar.gz">.tar.gz</a> · <a href="${base}/-/archive/${encodeRef(name)}.zip">.zip</a>
${prev ? html` · <a href="${base}/-/compare/${encodeURIComponent(prev)}...${encodeURIComponent(name)}">Compare with ${prev}</a> · ${sinceCommits.length} commits since ${prev}` : ''}</div>
</div>
${sinceCommits.length ? html`<section class="panesection"><h3>Commits since ${prev}</h3>${sinceCommits.slice(0, 50).map((c) => html`<div><a href="${base}/-/commit/${c.sha}">${c.subject}</a> <span class="muted small">${relTime(c.committerDate)}</span></div>`)}</section>` : ''}`;
  return repoLayout(state, repo, `Tag ${name}`, 'tags', body);
}
