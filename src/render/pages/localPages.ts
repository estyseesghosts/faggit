/** Status, stashes, worktrees, nested, reflog, about pages. */
import type { AppState, Repo } from '../../context';
import { html, raw, escapeHtml } from '../html';
import { repoLayout } from './common';
import { getStatus } from '../../git/status';
import { diffWorktree, diffCommit } from '../../git/diff';
import { diffView } from '../components/diffview';
import { listStashes, worktreeList, reflog, listSubmodules } from '../../git/local';
import { listBranches, headInfo, verifyCommit, containingRefs } from '../../git/refs';
import { getCommit } from '../../git/log';
import { countObjects, listPacks, listHooks, shallowCommits, repoFlags, repoDescription, repoTopicsLicense } from '../../git/meta';
import { configListRedacted, getRemotes } from '../../git/remotes';
import { readBlobAt, decodeText } from '../../git/blob';
import { relTime, fmtDate, shortSha, fmtBytes } from '../time';
import { escapeRepoId, shortenHome } from '../../git/repo';
import { copyButton, encodeRef, avatar, banner, remoteBadges } from '../components/common';
import { encPath } from './repo';
import { join } from 'node:path';
import { runGit } from '../../git/exec';
import { targetOf } from '../../git/repo';
import { readFile } from 'node:fs/promises';

/** Status page (§10.3). */
export async function statusPage(state: AppState, repo: Repo, params: URLSearchParams): Promise<string> {
  const base = `/${escapeRepoId(repo.id)}`;
  if (repo.isBare) return repoLayout(state, repo, 'Status', 'status', html`<div class="box muted">Bare repository — no working tree.</div>`);
  const entries = await getStatus(repo);
  const flags = await repoFlags(repo, (await headInfo(repo)).branch);
  const stagedEntries = entries.filter((e) => e.x !== '.' && e.x !== '?' && e.x !== '!');
  const unstagedEntries = entries.filter((e) => e.y !== '.' && e.kind === 'tracked');
  const untracked = entries.filter((e) => e.kind === 'untracked');
  const conflicted = entries.filter((e) => e.kind === 'conflicted');
  const opts = { maxDiffBytes: state.config.maxDiffBytes, whitespace: params.get('w') === '1' };
  const stagedFiles = await diffWorktree(repo, true, opts).catch(() => []);
  const unstagedFiles = await diffWorktree(repo, false, opts).catch(() => []);
  const opBanner = flags.operation ? banner('warn', html`${flags.operation}`) : '';
  const section = (title: string, files: Awaited<ReturnType<typeof diffWorktree>>, emptyText: string): ReturnType<typeof html> => {
    if (files.length === 0) return html`<section class="panesection"><h2>${title}</h2><p class="muted">${emptyText}</p></section>`;
    return html`<section><h2>${title}</h2>${diffView(repo, files, { ctxTag: title, viewNewRef: ':worktree' })}</section>`;
  };
  const untrackedList = untracked.length
    ? html`<ul class="filelist">${untracked.map((e) => html`<li><a href="${base}/-/blob/%3Aworktree/${encPath(e.path)}">${e.path}</a> <code class="muted small">${shortenHome(join(repo.worktreePath ?? '', e.path))}</code> ${copyButton(join(repo.worktreePath ?? '', e.path), '')}</li>`)}</ul>`
    : html`<p class="muted">No untracked files.</p>`;
  const conflictList = conflicted.length
    ? html`<ul>${conflicted.map((e) => html`<li>${e.path} <span class="badge">conflicted</span></li>`)}</ul>` : '';
  const body = html`
<div class="pagehead"><h1>Status</h1> <span class="muted">${entries.length} change${entries.length === 1 ? '' : 's'}</span>
<a class="btn small spanauto" href="${base}/-/tree/%3Aworktree/">Browse working tree</a></div>
${opBanner ? (opBanner as ReturnType<typeof html>) : ''}
${conflictList ? html`<section class="panesection"><h2>Conflicted</h2>${conflictList}</section>` : ''}
${section('Staged', stagedFiles, `No staged changes. (${stagedEntries.length} entries)`)}
${section('Unstaged', unstagedFiles, `No unstaged changes. (${unstagedEntries.length} entries)`)}
<section class="panesection"><h2>Untracked</h2>${untrackedList}</section>`;
  const pathItems = repo.worktreePath ? [{ label: 'Worktree', path: repo.worktreePath }] : [];
  return repoLayout(state, repo, 'Status', 'status', body, { pathItems });
}

/** Stashes list. */
export async function stashesPage(state: AppState, repo: Repo, params: URLSearchParams): Promise<string> {
  const base = `/${escapeRepoId(repo.id)}`;
  void params;
  const stashes = await listStashes(repo);
  const rows: Array<ReturnType<typeof html>> = [];
  for (const s of stashes) {
    const files = await diffCommit(repo, s.sha, { maxDiffBytes: state.config.maxDiffBytes, parent: s.parents[0] ?? null }).catch(() => []);
    rows.push(html`<tr class="tablerow"><td><a href="${base}/-/stash/${s.n}"><code>${s.selector}</code></a></td><td>${s.message} <span class="muted small">${s.branch}</span></td><td>${fmtDate(s.date)} (${relTime(s.date)})</td><td>${files.length} files</td><td class="small"><code title="git -C ${shortenHome(repo.worktreePath ?? repo.gitDir)} stash show -p ${s.selector}">git stash show -p ${s.selector}</code> ${copyButton(`git -C ${repo.worktreePath ?? repo.gitDir} stash show -p ${s.selector}`, '')}</td></tr>`);
  }
  const body = html`
<div class="pagehead"><h1>Stashes</h1></div>
<table class="datatable"><thead><tr><th>Stash</th><th>Message</th><th>Date</th><th>Files</th><th>Show command</th></tr></thead><tbody>${rows.length ? rows : html`<tr><td colspan="5" class="muted">No stashes.</td></tr>`}</tbody></table>`;
  return repoLayout(state, repo, 'Stashes', 'stashes', body);
}

/** Stash detail. */
export async function stashDetailPage(state: AppState, repo: Repo, n: number): Promise<string> {
  const base = `/${escapeRepoId(repo.id)}`;
  void base;
  const stashes = await listStashes(repo);
  const s = stashes.find((x) => x.n === n) ?? stashes[n];
  if (!s) return repoLayout(state, repo, 'Stash', 'stashes', html`<div class="box muted">Stash not found.</div>`);
  const c = await getCommit(repo, s.sha);
  const files = await diffCommit(repo, s.sha, { maxDiffBytes: state.config.maxDiffBytes, parent: s.parents[0] ?? null });
  let indexFiles: Awaited<ReturnType<typeof diffCommit>> = [];
  let untrackedFiles: Awaited<ReturnType<typeof diffCommit>> = [];
  if (s.parents[1]) indexFiles = await diffCommit(repo, s.parents[1], { maxDiffBytes: state.config.maxDiffBytes, parent: s.parents[0] ?? null }).catch(() => []);
  if (s.parents[2]) untrackedFiles = await diffCommit(repo, s.parents[2], { maxDiffBytes: state.config.maxDiffBytes, parent: null }).catch(() => []);
  const body = html`
<div class="pagehead"><h1>${s.selector}</h1></div>
<div class="panelead"><p>${s.message}</p>
<div class="muted small">${c ? `${c.authorName} · ${fmtDate(c.committerDate)}` : ''} · branch ${s.branch} · <code>${shortSha(s.sha)}</code></div>
<div class="small"><code>git -C ${shortenHome(repo.worktreePath ?? repo.gitDir)} stash show -p ${s.selector}</code> ${copyButton(`git -C ${repo.worktreePath ?? repo.gitDir} stash show -p ${s.selector}`)}</div>
</div>
${diffView(repo, files, { ctxTag: s.sha, viewNewRef: s.sha, viewOldRef: s.parents[0] ?? null })}
${indexFiles.length ? html`<h2>Index changes</h2>${diffView(repo, indexFiles, { ctxTag: `${s.sha}-index` })}` : ''}
${untrackedFiles.length ? html`<h2>Untracked files</h2>${diffView(repo, untrackedFiles, { ctxTag: `${s.sha}-untracked` })}` : ''}`;
  const pathItems: Array<{ label: string; path?: string; text?: string }> = [];
  pathItems.push({ label: 'Stash command', text: `git -C ${repo.worktreePath ?? repo.gitDir} stash show -p ${s.selector}` });
  if (repo.worktreePath) pathItems.push({ label: 'Worktree', path: repo.worktreePath });
  return repoLayout(state, repo, `Stash ${n}`, 'stashes', body, { pathItems });
}

/** Worktrees page. */
export async function worktreesPage(state: AppState, repo: Repo): Promise<string> {
  const wts = await worktreeList(repo);
  const rows = wts.map((w) => {
    const child = [...state.byWorktree.values()].find((r) => r.worktreePath === w.path);
    const headC = w.head ? null : null; void headC;
    return html`<tr class="tablerow"><td><code>${shortenHome(w.path)}</code> ${copyButton(w.path, '')}
<div class="muted small">${escapeHtml(w.path)}</div>
${child ? html`<div class="small"><a href="/${escapeRepoId(child.id)}">Open repo</a></div>` : ''}</td>
<td>${w.branch ? html`<a href="/${escapeRepoId(repo.id)}/-/tree/${encodeRef(w.branch.replace(/^refs\/heads\//, ''))}/">${escapeHtml(w.branch.replace(/^refs\/heads\//, ''))}</a>` : w.detached ? html`detached <code>${shortSha(w.head)}</code>` : w.bare ? html`<span class="badge">bare</span>` : '—'}</td>
<td class="small">${w.locked !== null ? html`<span class="badge">locked${w.locked ? `: ${w.locked}` : ''}</span>` : ''} ${w.prunable !== null ? html`<span class="badge">prunable${w.prunable ? `: ${w.prunable}` : ''}</span>` : ''}</td></tr>`;
  });
  const body = html`
<div class="pagehead"><h1>Worktrees</h1></div>
<table class="datatable"><thead><tr><th>Path</th><th>Branch / HEAD</th><th>State</th></tr></thead><tbody>${rows.length ? rows : html`<tr><td colspan="3" class="muted">No worktrees.</td></tr>`}</tbody></table>`;
  return repoLayout(state, repo, 'Worktrees', 'worktrees', body);
}

/** Nested + submodules page. */
export async function nestedPage(state: AppState, repo: Repo): Promise<string> {
  const base = `/${escapeRepoId(repo.id)}`;
  void base;
  const head = await headInfo(repo);
  const ref = head.branch ?? head.sha ?? 'HEAD';
  const subs = repo.isBare ? [] : await listSubmodules(repo, ref).catch(() => []);
  const childRows: Array<ReturnType<typeof html>> = [];
  for (const cid of repo.children) {
    const child = state.byId.get(cid);
    if (!child) continue;
    const remotes = await getRemotes(child, state.config.hostMap);
    const st = child.isBare ? [] : await getStatus(child).catch(() => []);
    childRows.push(html`<tr class="tablerow"><td><span class="badge">${child.relation ?? child.kind}</span> <a href="/${escapeRepoId(child.id)}"><strong>${child.id}</strong></a></td><td><code>${shortenHome(child.worktreePath ?? child.gitDir)}</code> ${copyButton(child.worktreePath ?? child.gitDir, '')}</td><td>${remoteBadges(remotes)}</td><td>${child.isBare ? 'bare' : st.length ? `${st.length} changed` : 'clean'}</td></tr>`);
  }
  const subRows = subs.map((s) => {
    const childByPath = repo.worktreePath ? state.byWorktree.get(join(repo.worktreePath, s.path)) : undefined;
    return html`<tr class="tablerow"><td>${s.name} <code class="muted">${s.path}</code></td><td><code class="small">${s.url ? s.url.replace(/([^/]*:\/\/)[^/@]+@/, '$1***@') : '—'}</code></td><td><code>${shortSha(s.recordedSha)}</code></td><td>${s.headSha ? html`<code>${shortSha(s.headSha)}</code>` : '—'}</td><td><span class="badge">${s.state}</span>${childByPath ? html` <a href="/${escapeRepoId(childByPath.id)}">open</a>` : ''}</td></tr>`;
  });
  const body = html`
<div class="pagehead"><h1>Related repositories</h1></div>
<section><h2>Children (${repo.children.length})</h2>
<table class="datatable"><thead><tr><th>Kind</th><th>Path</th><th>Remotes</th><th>Status</th></tr></thead><tbody>${childRows.length ? childRows : html`<tr><td colspan="4" class="muted">No nested repositories.</td></tr>`}</tbody></table></section>
<section><h2>Submodules (${subs.length})</h2>
<table class="datatable"><thead><tr><th>Name</th><th>URL</th><th>Recorded</th><th>Checked out</th><th>State</th></tr></thead><tbody>${subRows.length ? subRows : html`<tr><td colspan="5" class="muted">No submodules at HEAD.</td></tr>`}</tbody></table></section>`;
  return repoLayout(state, repo, 'Nested', 'nested', body);
}

/** Reflog page. */
export async function reflogPage(state: AppState, repo: Repo, params: URLSearchParams): Promise<string> {
  const base = `/${escapeRepoId(repo.id)}`;
  const refParam = params.get('ref') ?? 'HEAD';
  const branches = await listBranches(repo);
  const entries = await reflog(repo, refParam, 100);
  const rows: Array<ReturnType<typeof html>> = [];
  for (const e of entries) {
    const contained = e.sha && e.sha !== '0000000000000000000000000000000000000000'
      ? await containingRefs(repo, e.sha, 1).then((c) => c.length > 0).catch(() => true)
      : false;
    rows.push(html`<tr class="tablerow"><td><code class="small">${e.selector}</code></td><td>${e.action} ${!contained && e.sha ? html`<span class="badge">unreachable</span>` : ''}</td><td><a href="${base}/-/commit/${e.sha}"><code>${shortSha(e.sha)}</code></a></td><td>${fmtDate(e.date)} (${relTime(e.date)})</td></tr>`);
  }
  const body = html`
<div class="pagehead"><h1>Reflog</h1></div>
<form method="get" class="toolbar"><label class="field"><span>Ref:</span><select name="ref"><option value="HEAD" ${refParam === 'HEAD' ? 'selected' : ''}>HEAD</option>${branches.map((b) => html`<option value="${escapeHtml(b.short)}" ${refParam === b.short ? 'selected' : ''}>${b.short}</option>`)}</select></label><button type="submit">Show</button></form>
<table class="datatable"><thead><tr><th>Selector</th><th>Action</th><th>Commit</th><th>Date</th></tr></thead><tbody>${rows.length ? rows : html`<tr><td colspan="4" class="muted">No reflog entries (or ref unavailable).</td></tr>`}</tbody></table>`;
  return repoLayout(state, repo, 'Reflog', 'reflog', body);
}

/** About / internals page. */
export async function aboutPage(state: AppState, repo: Repo): Promise<string> {
  const head = await headInfo(repo);
  const ref = head.branch ?? head.sha ?? 'HEAD';
  const co = await countObjects(repo);
  const packs = await listPacks(repo);
  const hooks = await listHooks(repo);
  const shallow = await shallowCommits(repo);
  const flags = await repoFlags(repo, ref);
  const cfg = await configListRedacted(repo);
  let exclude = '';
  try { exclude = await readFile(join(repo.commonDir, 'info', 'exclude'), 'utf8'); } catch { exclude = ''; }
  let gitattributes = '';
  if (!repo.isBare) {
    const b = await readBlobAt(repo, ref, '.gitattributes').catch(() => null);
    gitattributes = b ? decodeText(b).text : '';
  }
  const extR = await runGit(targetOf(repo), ['config', '--get-regexp', '^extensions\\.']);
  const extensions = extR.ok ? extR.text.trim() : '';
  const isShallowR = await runGit(targetOf(repo), ['rev-parse', '--is-shallow-repository']);
  const desc = await repoDescription(repo, ref).catch(() => '');
  const tl = await repoTopicsLicense(repo, ref).catch(() => ({ topics: [], license: null, homepage: '' }));
  const body = html`
<div class="pagehead"><h1>About / internals</h1></div>
<section class="panesection"><h2>Repository</h2>
<dl class="kv small">
<dt>Worktree:</dt><dd>${repo.worktreePath ? html`<code>${shortenHome(repo.worktreePath)}</code> ${copyButton(repo.worktreePath, '')}` : '(bare)'}</dd>
<dt>Git dir:</dt><dd><code>${shortenHome(repo.gitDir)}</code> ${copyButton(repo.gitDir, '')}</dd>
<dt>Common dir:</dt><dd><code>${shortenHome(repo.commonDir)}</code> ${copyButton(repo.commonDir, '')}</dd>
<dt>HEAD:</dt><dd>${head.branch ? html`<code>${head.branch}</code>` : head.detached ? html`<code>${head.sha ?? ''}</code>` : 'unborn'}</dd>
<dt>Description:</dt><dd>${desc || '—'}</dd>
<dt>License:</dt><dd>${tl.license ?? '—'}</dd>
<dt>Topics:</dt><dd>${tl.topics.join(', ') || '—'}</dd>
<dt>Flags:</dt><dd>${[flags.shallow ? 'shallow' : '', flags.partial ? 'partial' : '', flags.lfs ? 'LFS' : '', flags.sparse ? 'sparse' : ''].filter(Boolean).join(', ') || '—'}</dd>
<dt>Shallow:</dt><dd>${isShallowR.ok ? escapeHtml(isShallowR.text.trim()) : '—'} · ${shallow.length} boundary commits${shallow.length ? html` ${shallow.slice(0, 20).map((s) => html`<code>${shortSha(s)}</code>`)}` : ''}</dd>
</dl></section>
<section class="panesection"><h2>Objects</h2>
<table class="datatable"><tbody>${Object.entries(co).map(([k, v]) => html`<tr><td>${escapeHtml(k)}</td><td>${escapeHtml(v)}</td></tr>`)}</tbody></table>
<h3>Pack files</h3>
${packs.length ? html`<table class="datatable"><tbody>${packs.map((p) => html`<tr><td><code>${p.name}</code> ${copyButton(join(repo.commonDir, 'objects', 'pack', p.name), '')}</td><td>${fmtBytes(p.size)}</td><td>${p.keep ? '<span class="badge">.keep</span>' : ''} ${p.promisor ? '<span class="badge">.promisor</span>' : ''}</td></tr>`)}</tbody></table>` : '<p class="muted">No packs.</p>'}
</section>
<section class="panesection"><h2>Config (redacted, read-only)</h2><pre class="configview">${escapeHtml(cfg)}</pre></section>
<section class="panesection"><h2>info/exclude</h2><pre>${escapeHtml(exclude || '(empty)')}</pre></section>
${gitattributes ? html`<section class="panesection"><h2>.gitattributes at HEAD</h2><pre>${escapeHtml(gitattributes)}</pre></section>` : ''}
<section class="panesection"><h2>Hooks present</h2><div>${hooks.length ? hooks.map((h) => html`<code>${h}</code>`) : '<span class="muted">None (samples only).</span>'}</div></section>
${extensions ? html`<section class="panesection"><h2>Extensions</h2><pre>${escapeHtml(extensions)}</pre></section>` : ''}`;
  return repoLayout(state, repo, 'About', 'about', body);
}
