/** Commits list, commit detail, compare. */
import type { AppState, Repo } from '../../context';
import { html, raw, escapeHtml } from '../html';
import { repoLayout } from './common';
import { commitRow, commitGroup, graphSvg, copyButton, refSelector, banner, pager, signatureBadge, encodeRef, avatar } from '../components/common';
import { listCommits, getCommit, countCommits, type CommitInfo } from '../../git/log';
import { listBranches, listTags, defaultBranch, verifyCommit, headInfo, aheadBehind, containingRefs, isContained } from '../../git/refs';
import { diffCommit, diffTree, combinedPatch } from '../../git/diff';
import { diffView } from '../components/diffview';
import { renderMarkdown } from '../markdown';
import { relTime, fmtDate, shortSha } from '../time';
import { escapeRepoId, shortenHome } from '../../git/repo';
import { getRemotes, webUrls } from '../../git/remotes';
import { encPath } from './repo';
import { runGit } from '../../git/exec';
import { targetOf } from '../../git/repo';
import { join } from 'node:path';

function groupCommits(commits: CommitInfo[]): Array<[string, CommitInfo[]]> {
  const groups = new Map<string, CommitInfo[]>();
  for (const c of commits) {
    const d = new Date(c.committerDate * 1000);
    const label = d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
    const list = groups.get(label) ?? []; list.push(c); groups.set(label, list);
  }
  return [...groups.entries()];
}

/** Commits page. */
export async function commitsPage(
  state: AppState, repo: Repo, ref: string, relPath: string, params: URLSearchParams,
): Promise<string> {
  const base = `/${escapeRepoId(repo.id)}`;
  const branches = await listBranches(repo);
  const tags = await listTags(repo);
  const def = await defaultBranch(repo);
  const author = params.get('author') ?? '';
  const since = params.get('since') ?? '';
  const until = params.get('until') ?? '';
  const grepQ = params.get('grep') ?? '';
  const pickaxe = params.get('S') ?? '';
  const regexG = params.get('G') ?? '';
  const firstParent = params.get('firstparent') === '1';
  const noMerges = params.get('nomerges') === '1';
  const graph = params.get('graph') === '1';
  const after = params.get('after') ?? '';
  const page = Number(params.get('page') ?? '1') || 1;
  // Authors for dropdown (top)
  const authorRows = await listCommits(repo, { ref, limit: 200 }).catch(() => [] as CommitInfo[]);
  const authorSet = new Map<string, string>();
  for (const c of authorRows) authorSet.set(c.authorEmail, c.authorName);
  let commits: CommitInfo[];
  let skip = (page - 1) * 50;
  if (after) {
    // Cursor fallback via skip computed from position of after in full list is expensive; use --skip large? Instead fetch with rev excluding after ancestry: use ref ^after? Simpler: log ref with skip derived by searching.
    // Approach: get commits after this sha by listing ref and slicing.
    const all = await listCommits(repo, { ref, limit: 500, ...(author ? { author } : {}), ...(grepQ ? { grep: grepQ } : {}) });
    const idx = all.findIndex((c) => c.sha === after);
    commits = idx >= 0 ? all.slice(idx + 1, idx + 51) : [];
    skip = idx >= 0 ? idx + 1 : 0;
    void skip;
  } else {
    commits = await listCommits(repo, {
      ref, path: relPath || undefined, limit: 50, skip,
      author: author || undefined, since: since || undefined, until: until || undefined,
      grep: grepQ || undefined, pickaxe: pickaxe || undefined, regexChange: regexG || undefined,
      firstParent, noMerges, follow: Boolean(relPath),
    });
  }
  const total = (!author && !grepQ && !since && !until && !pickaxe && !regexG) ? await countCommits(repo, ref, relPath || undefined) : null;
  const groups = groupCommits(commits);
  const graphHtml = graph && commits.length ? html`<div class="graphwrap">${graphSvg(commits)}</div>` : '';
  const rowsByGroup = groups.map(([label, list]) =>
    commitGroup(label, list.map((c) => commitRow(repo, c, graph ? { graphLane: 0 } : {}))));
  const olderHref = commits.length === 50 ? (() => {
    const p = new URLSearchParams(params); p.set('page', String(page + 1)); p.delete('after');
    return `${base}/-/commits/${encodeRef(ref)}/${relPath ? encPath(relPath) : ''}?${p.toString()}`;
  })() : null;
  const newerHref = page > 1 ? (() => {
    const p = new URLSearchParams(params); p.set('page', String(page - 1)); p.delete('after');
    return `${base}/-/commits/${encodeRef(ref)}/${relPath ? encPath(relPath) : ''}?${p.toString()}`;
  })() : null;
  const form = html`<form class="toolbar wrap" method="get">
<span class="toolgroup">
<label class="field"><span>Author:</span><input name="author" value="${author}" placeholder="Name/email" list="authors"></label>
<datalist id="authors">${[...authorSet.entries()].map(([email, name]) => html`<option value="${escapeHtml(email)}">${name}</option>`)}</datalist>
<label class="field"><span>Since:</span><input name="since" value="${since}" placeholder="2024-01-01"></label>
<label class="field"><span>Until:</span><input name="until" value="${until}" placeholder="2024-12-31"></label>
<label class="field"><span>Message:</span><input name="grep" value="${grepQ}" placeholder="Search"></label>
<label class="field"><span>Pickaxe -S:</span><input name="S" value="${pickaxe}"></label>
<label class="field"><span>Regex -G:</span><input name="G" value="${regexG}"></label>
</span>
<span class="toolsep" aria-hidden="true"></span>
<span class="toolgroup">
<label><input type="checkbox" name="firstparent" value="1" ${firstParent ? 'checked' : ''}> first-parent</label>
<label><input type="checkbox" name="nomerges" value="1" ${noMerges ? 'checked' : ''}> no merges</label>
<label><input type="checkbox" name="graph" value="1" ${graph ? 'checked' : ''}> graph</label>
</span>
<span class="spanauto"><button type="submit">Filter</button></span>
</form>`;
  const body = html`
<div class="pagehead"><h1>Commits ${relPath ? html`<span class="muted">· ${relPath}</span>` : ''}</h1>
${refSelector(repo.id, ref, [...branches.map((b) => b.short), ...tags.map((t) => t.short)], [], 'commits')}
<a class="btn small spanauto" href="${base}/-/graph/${encodeRef(ref)}">Graph view</a>
</div>
${form}
<div class="commitslayout">${graphHtml}<div class="commitsmain">${rowsByGroup.length ? rowsByGroup : html`<div class="box muted">No commits match.</div>`}</div></div>
<div class="panebottom"><span class="muted small">${total !== null ? html`${total.toLocaleString()} commits` : html`${commits.length} shown`}</span>${pager(newerHref, olderHref)}</div>`;
  const pathItems = repo.worktreePath
    ? [{ label: 'Worktree', path: repo.worktreePath }, { label: 'Git dir', path: repo.gitDir }]
    : [{ label: 'Git dir', path: repo.gitDir }];
  void def;
  return repoLayout(state, repo, `Commits · ${repo.id}`, 'commits', body, { pathItems });
}

/** Commit detail page. */
export async function commitPage(
  state: AppState, repo: Repo, shaInput: string, params: URLSearchParams,
): Promise<string> {
  const base = `/${escapeRepoId(repo.id)}`;
  const sha = await verifyCommit(repo, shaInput) ?? (await (async () => {
    const r = await runGit(targetOf(repo), ['rev-parse', '--verify', '--end-of-options', `${shaInput}^{object}`]);
    return r.ok ? r.text.trim() : null;
  })());
  if (!sha) return repoLayout(state, repo, 'Commit', 'commits', html`<div class="box muted">Commit not found: ${escapeHtml(shaInput)}</div>`);
  const c = await getCommit(repo, sha);
  if (!c) return repoLayout(state, repo, 'Commit', 'commits', html`<div class="box muted">Commit not found.</div>`);
  // Notes
  const notesR = await runGit(targetOf(repo), ['log', '-1', '--notes', '--format=%N', sha]);
  const notes = notesR.ok ? notesR.text.trim() : '';
  const descR = await runGit(targetOf(repo), ['describe', '--tags', sha]);
  const describe = descR.ok ? descR.text.trim() : '';
  const contained = await containingRefs(repo, sha, 50).catch(() => []);
  const split = params.get('split') === '1';
  const whitespace = params.get('w') === '1';
  const parentParam = params.get('parent');
  const isMerge = c.parents.length > 1;
  let files: Awaited<ReturnType<typeof diffCommit>> = [];
  let combined = '';
  if (isMerge && parentParam === 'cc') {
    combined = await combinedPatch(repo, sha);
  } else {
    const parent = parentParam && /^\d+$/.test(parentParam) ? c.parents[Number(parentParam)] ?? c.parents[0] : (c.parents[0] ?? null);
    files = await diffCommit(repo, sha, { maxDiffBytes: state.config.maxDiffBytes, whitespace, parent });
  }
  const remotes = await getRemotes(repo, state.config.hostMap);
  let remoteCommitUrl: string | null = null;
  let notPushed = false;
  for (const r of remotes) {
    if (!r.webBase) continue;
    const pushed = await isContained(repo, sha, `refs/remotes/${r.name}`).catch(() => false);
    if (pushed) { remoteCommitUrl = webUrls(r.webType, r.webBase, 'commit', { sha }); break; }
    notPushed = true;
  }
  const parentLinks = c.parents.map((p, i) => html`<a href="${base}/-/commit/${p}"><code>${shortSha(p)}</code></a>${i < c.parents.length - 1 ? ', ' : ''}`);
  const bodyText = c.body.trim();
  const bodyRest = bodyText.startsWith(c.subject) ? bodyText.slice(c.subject.length).trim() : bodyText;
  const body = html`
<div class="commithead box">
<h1>${c.subject}</h1>
${bodyRest ? html`<pre class="commitbodytext">${bodyRest}</pre>` : ''}
<div class="muted small">
${avatar(c.authorEmail, c.authorName, 20)} ${c.authorName} authored <time datetime="${new Date(c.authorDate * 1000).toISOString()}">${fmtDate(c.authorDate)} (${relTime(c.authorDate)})</time>
${c.committerEmail !== c.authorEmail ? html` · ${avatar(c.committerEmail, c.committerName, 16)} ${c.committerName} committed <time datetime="${new Date(c.committerDate * 1000).toISOString()}">${fmtDate(c.committerDate)}</time>` : ''}
${signatureBadge(c.signature)}
</div>
<div class="metarow">
<span>Parents: ${c.parents.length ? parentLinks : '<span class="muted">root commit (no parent)</span>'} (${c.parents.length} parent${c.parents.length === 1 ? '' : 's'})</span>
<span><code>${c.sha}</code> ${copyButton(c.sha)}</span>
${describe ? html`<span class="muted">${escapeHtml(describe)}</span>` : ''}
<span class="toolgroup"><a class="btn small" href="${base}/-/tree/${sha}/">Browse files</a>
<a class="btn small" href="${base}/-/commit/${sha}.patch">.patch</a>
<a class="btn small" href="${base}/-/commit/${sha}.diff">.diff</a></span>
${remoteCommitUrl ? html`<a class="btn small" href="${remoteCommitUrl}">View on remote</a>` : notPushed ? html`<span class="muted small">not pushed to remote</span>` : ''}
</div>
<div class="muted small">Contained in: ${contained.length ? contained.map((x) => html`<span class="badge">${x.replace(/^refs\/(heads|tags)\//, '')}</span>`) : html`<span data-frag-contained="${sha}">not on any branch</span>`}</div>
${notes ? html`<section class="panesection notes"><h3>Notes</h3><pre>${notes}</pre></section>` : ''}
${isMerge ? html`<div class="mergetoggle">Merge diff:
<a href="${base}/-/commit/${sha}">first parent</a> ·
${c.parents.map((p, i) => html`<a href="${base}/-/commit/${sha}?parent=${i}">parent ${i + 1} (${shortSha(p)})</a>`).join(' · ')} ·
<a href="${base}/-/commit/${sha}?parent=cc">combined</a>
</div>` : ''}
</div>
${combined ? html`<pre class="diffraw">${escapeHtml(combined.slice(0, state.config.maxDiffBytes))}</pre>` : diffView(repo, files, { ctxTag: sha, split, whitespace, viewNewRef: sha, viewOldRef: c.parents[0] ?? null })}`;
  const wt = repo.worktreePath ? `git -C ${repo.worktreePath} show ${sha}` : `git --git-dir=${repo.gitDir} show ${sha}`;
  const pathItems: Array<{ label: string; path?: string; text?: string }> = [];
  if (repo.worktreePath) pathItems.push({ label: 'Worktree', path: repo.worktreePath });
  pathItems.push({ label: 'Show command', text: wt });
  pathItems.push({ label: 'Git dir', path: repo.gitDir });
  return repoLayout(state, repo, `${shortSha(sha)} · ${c.subject}`, 'commits', body, { pathItems });
}

/** Compare picker / result. */
export async function comparePage(
  state: AppState, repo: Repo, spec: string | null, params: URLSearchParams,
): Promise<string> {
  const base = `/${escapeRepoId(repo.id)}`;
  const branches = await listBranches(repo);
  const tags = await listTags(repo);
  const def = await defaultBranch(repo) ?? 'HEAD';
  const refNames = [...branches.map((b) => b.short), ...tags.map((t) => t.short)];
  const baseRef = params.get('base') ?? def;
  const headRef = params.get('head') ?? 'HEAD';
  let baseName = baseRef; let headName = headRef; let dots = params.get('dots') ?? '...';
  if (spec) {
    if (spec.includes('...')) { const p = spec.split('...'); baseName = p[0]; headName = p.slice(1).join('...'); dots = '...'; }
    else if (spec.includes('..')) { const p = spec.split('..'); baseName = p[0]; headName = p.slice(1).join('..'); dots = '..'; }
  }
  if (!spec && !params.get('base') && !params.get('head')) {
    const picker = html`<div><h1>Compare</h1>
<form method="get" action="${base}/-/compare">
<label class="fieldrow"><span>Base:</span><select name="base">${refNames.map((r) => html`<option value="${escapeHtml(r)}" ${r === baseName ? 'selected' : ''}>${r}</option>`)}</select></label>
<label class="fieldrow"><span>Head:</span><select name="head">${refNames.map((r) => html`<option value="${escapeHtml(r)}" ${r === headName ? 'selected' : ''}>${r}</option>`)}</select></label>
<label class="fieldrow"><span>Range:</span><select name="dots"><option value="..." ${dots === '...' ? 'selected' : ''}>... (three-dot)</option><option value=".." ${dots === '..' ? 'selected' : ''}>.. (two-dot)</option></select></label>
<div class="modal-actions"><button type="submit">Compare</button></div>
</form></div>`;
    return repoLayout(state, repo, 'Compare', 'code', picker);
  }
  // :worktree compare alias -> status
  if (headName === ':worktree' || baseName === ':worktree') {
    const { statusPage } = await import('./localPages');
    return statusPage(state, repo, params);
  }
  const baseSha = await verifyCommit(repo, baseName);
  const headSha = await verifyCommit(repo, headName);
  if (!baseSha || !headSha) {
    return repoLayout(state, repo, 'Compare', 'code', html`<div class="box muted">Could not resolve one of the refs: ${escapeHtml(baseName)} / ${escapeHtml(headName)}</div>`);
  }
  let mergeBase: string | null = null;
  if (dots === '...') {
    const mb = await runGit(targetOf(repo), ['merge-base', baseSha, headSha]);
    mergeBase = mb.ok ? mb.text.trim() : null;
  }
  const from = dots === '...' && mergeBase ? mergeBase : baseSha;
  const ab = await aheadBehind(repo, baseSha, headSha);
  // aheadBehind(left=base,right=head): ahead=left-only(behind), behind=right-only(ahead)
  const headAhead = ab.behind; const headBehind = ab.ahead;
  const commits = await listCommits(repo, { ref: `${from}..${headSha}`, limit: 200 }).catch(() => []);
  const files = await diffTree(repo, from, headSha, { maxDiffBytes: state.config.maxDiffBytes, whitespace: params.get('w') === '1' });
  const groups = groupCommits(commits);
  const added = files.reduce((a, f) => a + Math.max(0, f.added), 0);
  const deleted = files.reduce((a, f) => a + Math.max(0, f.deleted), 0);
  const contributorsSet = new Set(commits.map((c) => c.authorEmail));
  const swapHref = `${base}/-/compare/${encodeURIComponent(headName)}...${encodeURIComponent(baseName)}`;
  const body = html`
<div class="pagehead"><h1>Compare ${escapeHtml(baseName)} ${dots} ${escapeHtml(headName)}</h1>
<a class="btn small spanauto" href="${swapHref}">Swap</a>
<span class="muted small">${dots === '...' ? (mergeBase ? html`Merge base <code>${shortSha(mergeBase)}</code>` : '') : ''}</span>
</div>
<div class="panelead">
<p>${escapeHtml(headName)} is <strong>${headAhead} ahead</strong>, <strong>${headBehind} behind</strong> ${escapeHtml(baseName)} · ${commits.length} commits · ${files.length} files changed · <span class="add">+${added}</span> <span class="del">−${deleted}</span> · ${contributorsSet.size} contributor${contributorsSet.size === 1 ? '' : 's'}</p>
</div>
<form method="get" action="${base}/-/compare" class="toolbar">
<label class="field"><span>Base:</span><input name="base" value="${escapeHtml(baseName)}"></label>
<label class="field"><span>Head:</span><input name="head" value="${escapeHtml(headName)}"></label>
<label class="field"><span>Range:</span><select name="dots"><option value="..." ${dots === '...' ? 'selected' : ''}>...</option><option value=".." ${dots === '..' ? 'selected' : ''}>..</option></select></label>
<span class="spanauto"><button type="submit">Compare</button></span>
</form>
${groups.map(([label, list]) => commitGroup(label, list.map((c) => commitRow(repo, c))))}
${diffView(repo, files, { ctxTag: `${baseSha}:${headSha}`, viewNewRef: headSha, viewOldRef: from })}`;
  return repoLayout(state, repo, 'Compare', 'code', body);
}
