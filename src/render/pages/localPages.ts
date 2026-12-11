/** Status, stashes, worktrees, nested, reflog, about pages. */
import { isJjRepo, type AppState, type Repo } from '../../context';
import { html, encodePath } from '../html';
import { repoLayout, repoPathItems } from './common';
import { getStatus } from '../../git/status';
import { diffWorktree, diffCommit, diffTree } from '../../git/diff';
import { jjHead, jjStatusText, jjConflictedCommitIds, jjOpLog, jjOpShow, jjWorkspaces } from '../../jj/meta';
import { diffView } from '../components/diffview';
import { listStashes, worktreeList, reflog, listSubmodules } from '../../git/local';
import { listBranches, headInfo, containingRefs } from '../../git/refs';
import { getCommit } from '../../git/log';
import { countObjects, listPacks, listHooks, shallowCommits, repoFlags, repoDescription, repoTopicsLicense } from '../../git/meta';
import { configListRedacted, getRemotes } from '../../git/remotes';
import { readBlobAt, decodeText } from '../../git/blob';
import { relTime, fmtDate, shortSha, fmtBytes } from '../time';
import { escapeRepoId, shortenHome } from '../../git/repo';
import { copyButton, encodeRef, banner, remoteBadges } from '../components/common';
import { hljsLangForFile } from './repo';
import { join } from 'node:path';
import { runGit } from '../../git/exec';
import { targetOf } from '../../git/repo';
import { readFile } from 'node:fs/promises';

/** Status page (§10.3). */
export async function statusPage(state: AppState, repo: Repo, params: URLSearchParams): Promise<string> {
  const base = `/${escapeRepoId(repo.id)}`;
  if (repo.isBare) return repoLayout(state, repo, 'Status', 'status', html`<div class="box muted">Bare repository — no working tree.</div>`);
  if (isJjRepo(repo)) {
    const opts = { maxDiffBytes: state.config.maxDiffBytes, whitespace: params.get('w') === '1' };
    const [head, statusText, conflictedIds] = await Promise.all([
      jjHead(repo).catch(() => null),
      jjStatusText(repo).catch(() => ''),
      jjConflictedCommitIds(repo).catch(() => []),
    ]);
    let diffSection: ReturnType<typeof html>;
    if (!head || !head.commitId) {
      diffSection = html`<section class="panesection"><h2>Working copy changes (@ vs @-)</h2><p class="muted">Working-copy commit unavailable.</p></section>`;
    } else {
      const files = head.parentCommitId
        ? await diffTree(repo, head.parentCommitId, head.commitId, opts).catch(() => [])
        : await diffCommit(repo, head.commitId, { ...opts, parent: null }).catch(() => []);
      diffSection = files.length
        ? html`<section><h2>Working copy changes (@ vs @-)</h2>${diffView(repo, files, { ctxTag: 'jj-working-copy', viewNewRef: head.commitId, viewOldRef: head.parentCommitId || null, langForFile: (fpath) => hljsLangForFile(fpath) })}</section>`
        : html`<section class="panesection"><h2>Working copy changes (@ vs @-)</h2><p class="muted">${head.parentCommitId ? 'No changes between @ and its parent.' : 'No changes against the empty tree.'}</p></section>`;
    }
    const body = html`
<div class="pagehead"><h1>Status</h1> <span class="muted">@ <code>${head?.changeId ?? ''}</code>${head?.commitId ? html` <code>${shortSha(head.commitId)}</code>` : ''}</span>
<a class="btn small spanauto" href="${base}/-/tree/%3Aworktree/">Browse working tree</a></div>
<section class="panesection"><h2>Working copy</h2>${statusText.trim() ? html`<pre>${statusText}</pre>` : html`<p class="muted">No working-copy status available.</p>`}</section>
${conflictedIds.length ? html`<section class="panesection"><h2>Conflicted commits</h2><ul>${conflictedIds.map((id) => html`<li><a href="${base}/-/commit/${id}"><code>${shortSha(id)}</code></a> <code class="muted small">${id}</code></li>`)}</ul></section>` : ''}
${diffSection}`;
    const pathItems = repoPathItems(repo, { includeGitDir: false });
    return repoLayout(state, repo, 'Status', 'status', body, { pathItems });
  }
  const entries = await getStatus(repo);
  const flags = await repoFlags(repo, (await headInfo(repo)).branch);
  const stagedEntries = entries.filter((e) => e.x !== '.' && e.x !== '?' && e.x !== '!');
  const unstagedEntries = entries.filter((e) => e.y !== '.' && e.kind === 'tracked');
  const untracked = entries.filter((e) => e.kind === 'untracked');
  const conflicted = entries.filter((e) => e.kind === 'conflicted');
  const opts = { maxDiffBytes: state.config.maxDiffBytes, whitespace: params.get('w') === '1' };
  const stagedFiles = await diffWorktree(repo, true, opts).catch(() => []);
  const unstagedFiles = await diffWorktree(repo, false, opts).catch(() => []);
  const opBanner: ReturnType<typeof html> = flags.operation ? banner('warn', html`${flags.operation}`) : html``;
  const section = (title: string, files: Awaited<ReturnType<typeof diffWorktree>>, emptyText: string): ReturnType<typeof html> => {
    if (files.length === 0) return html`<section class="panesection"><h2>${title}</h2><p class="muted">${emptyText}</p></section>`;
    return html`<section><h2>${title}</h2>${diffView(repo, files, { ctxTag: title, viewNewRef: ':worktree', langForFile: (fpath) => hljsLangForFile(fpath) })}</section>`;
  };
  const untrackedList = untracked.length
    ? html`<ul class="filelist">${untracked.map((e) => html`<li><a href="${base}/-/blob/%3Aworktree/${encodePath(e.path)}">${e.path}</a> <code class="muted small">${shortenHome(join(repo.worktreePath ?? '', e.path))}</code> ${copyButton(join(repo.worktreePath ?? '', e.path), '')}</li>`)}</ul>`
    : html`<p class="muted">No untracked files.</p>`;
  const conflictList = conflicted.length
    ? html`<ul>${conflicted.map((e) => html`<li>${e.path} <span class="badge">conflicted</span></li>`)}</ul>` : '';
  const body = html`
<div class="pagehead"><h1>Status</h1> <span class="muted">${entries.length} change${entries.length === 1 ? '' : 's'}</span>
<a class="btn small spanauto" href="${base}/-/tree/%3Aworktree/">Browse working tree</a></div>
${opBanner}
${conflictList ? html`<section class="panesection"><h2>Conflicted</h2>${conflictList}</section>` : ''}
${section('Staged', stagedFiles, `No staged changes. (${stagedEntries.length} entries)`)}
${section('Unstaged', unstagedFiles, `No unstaged changes. (${unstagedEntries.length} entries)`)}
<section class="panesection"><h2>Untracked</h2>${untrackedList}</section>`;
  const pathItems = repoPathItems(repo, { includeGitDir: false });
  return repoLayout(state, repo, 'Status', 'status', body, { pathItems });
}

/** Operations log page (jj). */
export async function operationsPage(state: AppState, repo: Repo, _params: URLSearchParams): Promise<string> {
  const base = `/${escapeRepoId(repo.id)}`;
  const ops = await jjOpLog(repo, 100).catch(() => []);
  const rows = ops.map((op) => {
    const sec = Math.floor(Date.parse(op.time) / 1000);
    const when = Number.isFinite(sec)
      ? html`<time datetime="${op.time}" title="${fmtDate(sec)}">${relTime(sec)}</time>`
      : op.time;
    return html`<tr class="tablerow"><td><a href="${base}/-/operations/${encodeRef(op.id)}" title="${op.id}"><code>${shortSha(op.id)}</code></a></td><td class="nowrap small">${when}</td><td class="small">${op.user}</td><td>${op.description}</td></tr>`;
  });
  const body = html`
<div class="pagehead"><h1>Operations</h1> <span class="muted">${ops.length} operation${ops.length === 1 ? '' : 's'}</span></div>
<table class="datatable"><thead><tr><th>Operation</th><th>Time</th><th>User</th><th>Description</th></tr></thead><tbody>${rows.length ? rows : html`<tr><td colspan="4" class="muted">No operations.</td></tr>`}</tbody></table>`;
  return repoLayout(state, repo, 'Operations', 'operations', body);
}

/** Operation detail page (jj). */
export async function operationPage(state: AppState, repo: Repo, opId: string): Promise<string> {
  const base = `/${escapeRepoId(repo.id)}`;
  const text = await jjOpShow(repo, opId).catch(() => '');
  const body = html`
<div class="pagehead"><h1>Operation</h1> <code>${opId}</code></div>
<p><a href="${base}/-/operations">Back to operations</a></p>
${text.trim() ? html`<pre>${text}</pre>` : html`<div class="box muted">Operation not available.</div>`}`;
  return repoLayout(state, repo, 'Operation', 'operations', body);
}

/** Workspaces page (jj). */
export async function workspacesPage(state: AppState, repo: Repo): Promise<string> {
  const base = `/${escapeRepoId(repo.id)}`;
  const workspaces = await jjWorkspaces(repo).catch(() => []);
  const currentWs = workspaces.find((w) => repo.jj && w.root === repo.jj.root)
    ?? (repo.worktreePath ? workspaces.find((w) => w.root === repo.worktreePath) : undefined);
  const rows = workspaces.map((w) => html`<tr class="tablerow"><td><strong>${w.name}</strong>${currentWs && w === currentWs ? html` <span class="badge">current</span>` : ''}</td><td><code>${shortenHome(w.root)}</code> ${copyButton(w.root, '')}<div class="muted small">${w.root}</div></td><td>@ <a href="${base}/-/commit/${encodeRef(w.commitId)}" title="${w.commitId}"><code>${w.changeId}</code></a> <code class="muted small">${shortSha(w.commitId)}</code></td></tr>`);
  const childIds = new Set(repo.children);
  const related = [...state.byId.values()].filter((r) => {
    if (r.id === repo.id) return false;
    const rel: string | null = r.relation;
    if (rel !== 'workspace' && rel !== 'worktree') return false;
    return childIds.has(r.id) || r.parentId === repo.id || (r.worktreePath !== null && workspaces.some((w) => w.root === r.worktreePath));
  });
  const relatedRows = related.map((r) => html`<tr class="tablerow"><td><span class="badge">${r.relation ?? r.kind}</span> <a href="/${escapeRepoId(r.id)}"><strong>${r.id}</strong></a></td><td><code>${shortenHome(r.worktreePath ?? r.gitDir)}</code> ${copyButton(r.worktreePath ?? r.gitDir, '')}</td><td><a href="/${escapeRepoId(r.id)}">Open</a></td></tr>`);
  const body = html`
<div class="pagehead"><h1>Workspaces</h1> <span class="muted">${workspaces.length} workspace${workspaces.length === 1 ? '' : 's'}</span></div>
<table class="datatable"><thead><tr><th>Name</th><th>Root</th><th>Working copy</th></tr></thead><tbody>${rows.length ? rows : html`<tr><td colspan="3" class="muted">No workspaces.</td></tr>`}</tbody></table>
${related.length ? html`<section><h2>Related repositories</h2><table class="datatable"><thead><tr><th>Repository</th><th>Path</th><th></th></tr></thead><tbody>${relatedRows}</tbody></table></section>` : ''}`;
  return repoLayout(state, repo, 'Workspaces', 'workspaces', body);
}

/** Stashes list. */
export async function stashesPage(state: AppState, repo: Repo, _params: URLSearchParams): Promise<string> {
  const base = `/${escapeRepoId(repo.id)}`;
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
  const stashes = await listStashes(repo);
  const s = stashes.find((x) => x.n === n);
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
${diffView(repo, files, { ctxTag: s.sha, viewNewRef: s.sha, viewOldRef: s.parents[0] ?? null, langForFile: (fpath) => hljsLangForFile(fpath) })}
${indexFiles.length ? html`<h2>Index changes</h2>${diffView(repo, indexFiles, { ctxTag: `${s.sha}-index`, langForFile: (fpath) => hljsLangForFile(fpath) })}` : ''}
${untrackedFiles.length ? html`<h2>Untracked files</h2>${diffView(repo, untrackedFiles, { ctxTag: `${s.sha}-untracked`, langForFile: (fpath) => hljsLangForFile(fpath) })}` : ''}`;
  const pathItems = repoPathItems(repo, {
    head: [{ label: 'Stash command', text: `git -C ${repo.worktreePath ?? repo.gitDir} stash show -p ${s.selector}` }],
    includeGitDir: false,
  });
  return repoLayout(state, repo, `Stash ${n}`, 'stashes', body, { pathItems });
}

/** Worktrees page. */
export async function worktreesPage(state: AppState, repo: Repo): Promise<string> {
  const wts = await worktreeList(repo);
  const rows = wts.map((w) => {
    const child = [...state.byWorktree.values()].find((r) => r.worktreePath === w.path);
    return html`<tr class="tablerow"><td><code>${shortenHome(w.path)}</code> ${copyButton(w.path, '')}
<div class="muted small">${w.path}</div>
${child ? html`<div class="small"><a href="/${escapeRepoId(child.id)}">Open repo</a></div>` : ''}</td>
<td>${w.branch ? html`<a href="/${escapeRepoId(repo.id)}/-/tree/${encodeRef(w.branch.replace(/^refs\/heads\//, ''))}/">${w.branch.replace(/^refs\/heads\//, '')}</a>` : w.detached ? html`detached <code>${shortSha(w.head)}</code>` : w.bare ? html`<span class="badge">bare</span>` : '—'}</td>
<td class="small">${w.locked !== null ? html`<span class="badge">locked${w.locked ? `: ${w.locked}` : ''}</span>` : ''} ${w.prunable !== null ? html`<span class="badge">prunable${w.prunable ? `: ${w.prunable}` : ''}</span>` : ''}</td></tr>`;
  });
  const body = html`
<div class="pagehead"><h1>Worktrees</h1></div>
<table class="datatable"><thead><tr><th>Path</th><th>Branch / HEAD</th><th>State</th></tr></thead><tbody>${rows.length ? rows : html`<tr><td colspan="3" class="muted">No worktrees.</td></tr>`}</tbody></table>`;
  return repoLayout(state, repo, 'Worktrees', 'worktrees', body);
}

/** Nested + submodules page. */
export async function nestedPage(state: AppState, repo: Repo): Promise<string> {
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
<form method="get" class="toolbar"><label class="field"><span>Ref:</span><select name="ref"><option value="HEAD" ${refParam === 'HEAD' ? 'selected' : ''}>HEAD</option>${branches.map((b) => html`<option value="${b.short}" ${refParam === b.short ? 'selected' : ''}>${b.short}</option>`)}</select></label><button type="submit">Show</button></form>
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
  let jjWorkspaceName = '';
  if (isJjRepo(repo) && repo.jj) {
    const ws = await jjWorkspaces(repo).catch(() => []);
    jjWorkspaceName = (ws.find((w) => w.root === repo.jj?.root)?.name
      ?? (repo.worktreePath ? ws.find((w) => w.root === repo.worktreePath)?.name : undefined)
      ?? 'default');
  }
  const body = html`
<div class="pagehead"><h1>About / internals</h1></div>
<section class="panesection"><h2>Repository</h2>
<dl class="kv small">
<dt>Worktree:</dt><dd>${repo.worktreePath ? html`<code>${shortenHome(repo.worktreePath)}</code> ${copyButton(repo.worktreePath, '')}` : '(bare)'}</dd>
<dt>Git dir:</dt><dd><code>${shortenHome(repo.gitDir)}</code> ${copyButton(repo.gitDir, '')}</dd>
<dt>Common dir:</dt><dd><code>${shortenHome(repo.commonDir)}</code> ${copyButton(repo.commonDir, '')}</dd>
${repo.jj ? html`<dt>JJ dir:</dt><dd><code>${shortenHome(join(repo.jj.root, '.jj'))}</code> ${copyButton(join(repo.jj.root, '.jj'), '')}</dd>
<dt>Backing git store:</dt><dd><code>${shortenHome(repo.jj.storeGitDir)}</code> ${copyButton(repo.jj.storeGitDir, '')}</dd>
<dt>Colocated:</dt><dd>${repo.jj.colocated ? 'yes' : 'no'}</dd>
<dt>Workspace:</dt><dd>${jjWorkspaceName}</dd>` : ''}
<dt>HEAD:</dt><dd>${head.branch ? html`<code>${head.branch}</code>` : head.detached ? html`<code>${head.sha ?? ''}</code>` : 'unborn'}</dd>
<dt>Description:</dt><dd>${desc || '—'}</dd>
<dt>License:</dt><dd>${tl.license ?? '—'}</dd>
<dt>Topics:</dt><dd>${tl.topics.join(', ') || '—'}</dd>
<dt>Flags:</dt><dd>${[flags.shallow ? 'shallow' : '', flags.partial ? 'partial' : '', flags.lfs ? 'LFS' : '', flags.sparse ? 'sparse' : ''].filter(Boolean).join(', ') || '—'}</dd>
<dt>Shallow:</dt><dd>${isShallowR.ok ? isShallowR.text.trim() : '—'} · ${shallow.length} boundary commits${shallow.length ? html` ${shallow.slice(0, 20).map((s) => html`<code>${shortSha(s)}</code>`)}` : ''}</dd>
</dl></section>
<section class="panesection"><h2>Objects</h2>
<table class="datatable"><tbody>${Object.entries(co).map(([k, v]) => html`<tr><td>${k}</td><td>${v}</td></tr>`)}</tbody></table>
<h3>Pack files</h3>
${packs.length ? html`<table class="datatable"><tbody>${packs.map((p) => html`<tr><td><code>${p.name}</code> ${copyButton(join(repo.commonDir, 'objects', 'pack', p.name), '')}</td><td>${fmtBytes(p.size)}</td><td>${p.keep ? html`<span class="badge">.keep</span>` : ''} ${p.promisor ? html`<span class="badge">.promisor</span>` : ''}</td></tr>`)}</tbody></table>` : html`<p class="muted">No packs.</p>`}
</section>
<section class="panesection"><h2>Config (redacted, read-only)</h2><pre class="configview">${cfg}</pre></section>
<section class="panesection"><h2>info/exclude</h2><pre>${exclude || '(empty)'}</pre></section>
${gitattributes ? html`<section class="panesection"><h2>.gitattributes at HEAD</h2><pre>${gitattributes}</pre></section>` : ''}
<section class="panesection"><h2>Hooks present</h2><div>${hooks.length ? hooks.map((h) => html`<code>${h}</code>`) : html`<span class="muted">None (samples only).</span>`}</div></section>
${extensions ? html`<section class="panesection"><h2>Extensions</h2><pre>${extensions}</pre></section>` : ''}`;
  return repoLayout(state, repo, 'About', 'about', body);
}
