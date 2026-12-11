/** Commits list, commit detail, compare. */
import type { AppState, Repo } from '../../context';
import { html, safeUrl, encodePath, type Html } from '../html';
import { jjCommitMeta, jjEvolog, resolveJjRev, type JjEvologEntry } from '../../jj/meta';
import { repoLayout, repoPathItems, refData, refSelectorFor } from './common';
import { commitRow, commitGroup, graphSvg, copyButton, refSelector, pager, signatureBadge, encodeRef, avatar, jjCommitBadges, banner } from '../components/common';
import { listCommits, getCommit, countCommits, type CommitInfo } from '../../git/log';
import { verifyCommit, aheadBehind, containingRefs, isContained } from '../../git/refs';
import { diffCommit, diffTree, combinedPatch } from '../../git/diff';
import { diffView } from '../components/diffview';
import { relTime, fmtDate, shortSha, timeEl } from '../time';
import { escapeRepoId } from '../../git/repo';
import { getRemotes, webUrls } from '../../git/remotes';
import { hljsLangForFile } from './repo';
import { runGit } from '../../git/exec';
import { targetOf } from '../../git/repo';

function groupCommits(commits: CommitInfo[]): Array<[string, CommitInfo[]]> {
  const groups = new Map<string, CommitInfo[]>();
  for (const c of commits) {
    const d = new Date(c.committerDate * 1000);
    const label = d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
    const list = groups.get(label) ?? []; list.push(c); groups.set(label, list);
  }
  return [...groups.entries()];
}

/** Epoch seconds for an evolog entry time (epoch number, Date, or ISO string). */
function evologTimestamp(time: JjEvologEntry['time']): number {
  const raw: unknown = time;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (raw instanceof Date) return Math.floor(raw.getTime() / 1000);
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\d+$/.test(trimmed)) return Number(trimmed);
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
  }
  return 0;
}

/** Commits shown per page. */
const COMMITS_PAGE_SIZE = 50;
/** Recent commits scanned for the author dropdown. */
const AUTHOR_DROPDOWN_LIMIT = 200;
/** First search window when locating a legacy plain-sha `after` cursor. */
const LEGACY_CURSOR_MIN_LIMIT = 500;
/** Upper bound for the legacy plain-sha `after` cursor search. */
const LEGACY_CURSOR_MAX_LIMIT = 100000;

/**
 * Parses an `after` cursor carrying a skip offset: either a bare offset
 * (`after=100`) or `<sha>:<offset>` (sha kept for readability/debugging;
 * the offset is authoritative). Returns null for legacy plain-sha cursors.
 */
function parseAfterCursor(after: string): number | null {
  const bare = /^(\d+)$/.exec(after);
  const keyed = bare ? null : /^[0-9a-f]{40,64}:(\d+)$/.exec(after);
  const digits = bare?.[1] ?? keyed?.[1];
  if (digits === undefined) return null;
  const n = Number(digits);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Commits page. */
export async function commitsPage(
  state: AppState, repo: Repo, ref: string, relPath: string, params: URLSearchParams,
): Promise<string> {
  const base = `/${escapeRepoId(repo.id)}`;
  const rd = await refData(state, repo);
  const branches = rd.branches;
  const tags = rd.tags;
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
  const authorRows = await listCommits(repo, { ref, limit: AUTHOR_DROPDOWN_LIMIT }).catch((): CommitInfo[] => []);
  const authorSet = new Map<string, string>();
  for (const c of authorRows) authorSet.set(c.authorEmail, c.authorName);
  const filterOpts = {
    path: relPath || undefined,
    author: author || undefined, since: since || undefined, until: until || undefined,
    grep: grepQ || undefined, pickaxe: pickaxe || undefined, regexChange: regexG || undefined,
    firstParent, noMerges, follow: Boolean(relPath),
  };
  let commits: CommitInfo[];
  let skip = (page - 1) * COMMITS_PAGE_SIZE;
  const cursorSkip = after ? parseAfterCursor(after) : null;
  if (cursorSkip !== null) {
    // Offset cursor: honor every filter via the skip-based listing.
    skip = cursorSkip;
    commits = await listCommits(repo, { ref, ...filterOpts, limit: COMMITS_PAGE_SIZE, skip });
  } else if (after) {
    // Legacy plain-sha cursor: locate it in the filtered history,
    // doubling the search window (no fixed cap) until found or exhausted.
    let foundAt = -1;
    commits = [];
    let searchLimit = LEGACY_CURSOR_MIN_LIMIT;
    while (foundAt < 0) {
      const all = await listCommits(repo, { ref, ...filterOpts, limit: searchLimit });
      foundAt = all.findIndex((c) => c.sha === after);
      if (foundAt >= 0) {
        commits = all.slice(foundAt + 1, foundAt + 1 + COMMITS_PAGE_SIZE);
        skip = foundAt + 1;
        break;
      }
      if (all.length < searchLimit || searchLimit >= LEGACY_CURSOR_MAX_LIMIT) break;
      searchLimit *= 2;
    }
    if (foundAt < 0) skip = 0;
  } else {
    commits = await listCommits(repo, { ref, ...filterOpts, limit: COMMITS_PAGE_SIZE, skip });
  }
  const total = (!author && !grepQ && !since && !until && !pickaxe && !regexG) ? await countCommits(repo, ref, relPath || undefined) : null;
  const metas = repo.jj ? await jjCommitMeta(repo, commits.map((c) => c.sha)) : null;
  const groups = groupCommits(commits);
  const graphHtml = graph && commits.length ? html`<div class="graphwrap">${graphSvg(commits)}</div>` : '';
  const rowsByGroup = groups.map(([label, list]) =>
    commitGroup(label, list.map((c) => commitRow(repo, c, {
      ...(graph ? { graphLane: 0 } : {}),
      jjMeta: metas?.get(c.sha),
    }))));
  const inCursorMode = cursorSkip !== null || Boolean(after);
  const olderHref = commits.length === COMMITS_PAGE_SIZE ? (() => {
    const p = new URLSearchParams(params);
    if (inCursorMode) {
      const last = commits[commits.length - 1];
      p.delete('page');
      p.set('after', last ? `${last.sha}:${skip + COMMITS_PAGE_SIZE}` : String(skip + COMMITS_PAGE_SIZE));
    } else {
      p.set('page', String(page + 1));
      p.delete('after');
    }
    return `${base}/-/commits/${encodeRef(ref)}/${relPath ? encodePath(relPath) : ''}?${p.toString()}`;
  })() : null;
  const newerHref = skip > 0 ? (() => {
    const p = new URLSearchParams(params);
    if (inCursorMode) {
      p.delete('page');
      p.set('after', String(Math.max(0, skip - COMMITS_PAGE_SIZE)));
    } else {
      p.set('page', String(page - 1));
      p.delete('after');
    }
    return `${base}/-/commits/${encodeRef(ref)}/${relPath ? encodePath(relPath) : ''}?${p.toString()}`;
  })() : null;
  const form = html`<form class="toolbar wrap" method="get">
<span class="toolgroup">
<label class="field"><span>Author:</span><input name="author" value="${author}" placeholder="Name/email" list="authors"></label>
<datalist id="authors">${[...authorSet.entries()].map(([email, name]) => html`<option value="${email}">${name}</option>`)}</datalist>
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
${repo.jj ? refSelectorFor(repo, rd, ref, 'commits') : refSelector(repo.id, ref, [...branches.map((b) => b.short), ...tags.map((t) => t.short)], [], 'commits')}
<a class="btn small spanauto" href="${base}/-/graph/${encodeRef(ref)}">Graph view</a>
</div>
${form}
<div class="commitslayout">${graphHtml}<div class="commitsmain">${rowsByGroup.length ? rowsByGroup : html`<div class="box muted">No commits match.</div>`}</div></div>
<div class="panebottom"><span class="muted small">${total !== null ? html`${total.toLocaleString()} commits` : html`${commits.length} shown`}</span>${pager(newerHref, olderHref)}</div>`;
  return repoLayout(state, repo, `Commits · ${repo.id}`, 'commits', body, { pathItems: repoPathItems(repo) });
}

/** Commit detail page. */
export async function commitPage(
  state: AppState, repo: Repo, shaInput: string, params: URLSearchParams,
): Promise<string> {
  const base = `/${escapeRepoId(repo.id)}`;
  const jjSha = repo.jj ? await resolveJjRev(repo, shaInput) : null;
  const sha = jjSha ?? await verifyCommit(repo, shaInput) ?? (await (async () => {
    const r = await runGit(targetOf(repo), ['rev-parse', '--verify', '--end-of-options', `${shaInput}^{object}`]);
    return r.ok ? r.text.trim() : null;
  })());
  if (!sha) return repoLayout(state, repo, 'Commit', 'commits', html`<div class="box muted">Commit not found: ${shaInput}</div>`);
  const c = await getCommit(repo, sha);
  if (!c) return repoLayout(state, repo, 'Commit', 'commits', html`<div class="box muted">Commit not found.</div>`);
  const jjMetaMap = repo.jj ? await jjCommitMeta(repo, [sha]) : null;
  const jjMeta = jjMetaMap?.get(sha) ?? (jjMetaMap ? [...jjMetaMap.values()][0] : undefined);
  const evolog: JjEvologEntry[] = repo.jj ? await jjEvolog(repo, sha, 20) : [];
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
  const evologSection: Html = repo.jj ? html`<section class="panesection evolog"><h3>Versions of this change (evolog)</h3>
${evolog.length ? html`<table class="datatable"><thead><tr><th>Version</th><th>Change</th><th>Description</th><th>Time</th><th>Operation</th></tr></thead><tbody>${evolog.map((e) => html`<tr class="tablerow">
<td><a href="${base}/-/commit/${e.commitId}"><code>${shortSha(e.commitId)}</code></a></td>
<td><code>${e.changeId}</code></td>
<td>${e.description.trim() || '(no description)'}</td>
<td>${timeEl(evologTimestamp(e.time))}</td>
<td><span class="muted small">${e.operation || '—'}</span></td>
</tr>`)}</tbody></table>` : html`<div class="box muted">No earlier versions recorded.</div>`}
</section>` : html``;
  const body = html`
<div class="commithead box">
<h1>${c.subject}</h1>
${bodyRest ? html`<pre class="commitbodytext">${bodyRest}</pre>` : ''}
<div class="muted small">
${avatar(c.authorEmail, c.authorName, 20)} ${c.authorName} authored <time datetime="${new Date(c.authorDate * 1000).toISOString()}">${fmtDate(c.authorDate)} (${relTime(c.authorDate)})</time>
${c.committerEmail !== c.authorEmail ? html` · ${avatar(c.committerEmail, c.committerName, 16)} ${c.committerName} committed <time datetime="${new Date(c.committerDate * 1000).toISOString()}">${fmtDate(c.committerDate)}</time>` : ''}
${signatureBadge(c.signature)}
${jjMeta ? jjCommitBadges(jjMeta) : ''}
</div>
<div class="metarow">
<span>Parents: ${c.parents.length ? parentLinks : html`<span class="muted">root commit (no parent)</span>`} (${c.parents.length} parent${c.parents.length === 1 ? '' : 's'})</span>
<span><code>${c.sha}</code> ${copyButton(c.sha)}</span>
${jjMeta ? html`<span>Change: <code>${jjMeta.changeId}</code> ${copyButton(jjMeta.changeId)}</span>` : ''}
${describe ? html`<span class="muted">${describe}</span>` : ''}
<span class="toolgroup"><a class="btn small" href="${base}/-/tree/${sha}/">Browse files</a>
<a class="btn small" href="${base}/-/commit/${sha}.patch">.patch</a>
<a class="btn small" href="${base}/-/commit/${sha}.diff">.diff</a></span>
${remoteCommitUrl ? html`<a class="btn small" href="${safeUrl(remoteCommitUrl)}">View on remote</a>` : notPushed ? html`<span class="muted small">not pushed to remote</span>` : ''}
</div>
${jjMeta?.conflicted ? banner('warn', html`This commit contains conflicts - jj stores them in the commit; descendants inherit them.`) : ''}
<div class="muted small">Contained in: ${contained.length ? contained.map((x) => html`<span class="badge">${x.replace(/^refs\/(heads|tags)\//, '')}</span>`) : html`<span data-frag-contained="${sha}">not on any branch</span>`}</div>
${notes ? html`<section class="panesection notes"><h3>Notes</h3><pre>${notes}</pre></section>` : ''}
${isMerge ? html`<div class="mergetoggle">Merge diff:
<a href="${base}/-/commit/${sha}">first parent</a> ·
${c.parents.map((p, i) => html`<a href="${base}/-/commit/${sha}?parent=${i}">parent ${i + 1} (${shortSha(p)})</a>${i < c.parents.length - 1 ? ' · ' : ''}`)} ·
<a href="${base}/-/commit/${sha}?parent=cc">combined</a>
</div>` : ''}
</div>
${evologSection}
${combined ? html`<pre class="diffraw">${combined.slice(0, state.config.maxDiffBytes)}</pre>` : diffView(repo, files, { ctxTag: sha, split, whitespace, viewNewRef: sha, viewOldRef: c.parents[0] ?? null, langForFile: (fpath) => hljsLangForFile(fpath) })}`;
  const wt = repo.worktreePath ? `git -C ${repo.worktreePath} show ${sha}` : `git --git-dir=${repo.gitDir} show ${sha}`;
  const pathItems = repoPathItems(repo, { middle: [{ label: 'Show command', text: wt }] });
  return repoLayout(state, repo, `${shortSha(sha)} · ${c.subject}`, 'commits', body, { pathItems });
}

/** Compare picker / result. */
export async function comparePage(
  state: AppState, repo: Repo, spec: string | null, params: URLSearchParams,
): Promise<string> {
  const base = `/${escapeRepoId(repo.id)}`;
  const rd = await refData(state, repo);
  const def = rd.def ?? 'HEAD';
  const refNames = [...rd.branches.map((b) => b.short), ...rd.tags.map((t) => t.short)];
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
<label class="fieldrow"><span>Base:</span><select name="base">${refNames.map((r) => html`<option value="${r}" ${r === baseName ? 'selected' : ''}>${r}</option>`)}</select></label>
<label class="fieldrow"><span>Head:</span><select name="head">${refNames.map((r) => html`<option value="${r}" ${r === headName ? 'selected' : ''}>${r}</option>`)}</select></label>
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
    return repoLayout(state, repo, 'Compare', 'code', html`<div class="box muted">Could not resolve one of the refs: ${baseName} / ${headName}</div>`);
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
<div class="pagehead"><h1>Compare ${baseName} ${dots} ${headName}</h1>
<a class="btn small spanauto" href="${swapHref}">Swap</a>
<span class="muted small">${dots === '...' ? (mergeBase ? html`Merge base <code>${shortSha(mergeBase)}</code>` : '') : ''}</span>
</div>
<div class="panelead">
<p>${headName} is <strong>${headAhead} ahead</strong>, <strong>${headBehind} behind</strong> ${baseName} · ${commits.length} commits · ${files.length} files changed · <span class="add">+${added}</span> <span class="del">−${deleted}</span> · ${contributorsSet.size} contributor${contributorsSet.size === 1 ? '' : 's'}</p>
</div>
<form method="get" action="${base}/-/compare" class="toolbar">
<label class="field"><span>Base:</span><input name="base" value="${baseName}"></label>
<label class="field"><span>Head:</span><input name="head" value="${headName}"></label>
<label class="field"><span>Range:</span><select name="dots"><option value="..." ${dots === '...' ? 'selected' : ''}>...</option><option value=".." ${dots === '..' ? 'selected' : ''}>..</option></select></label>
<span class="spanauto"><button type="submit">Compare</button></span>
</form>
${groups.map(([label, list]) => commitGroup(label, list.map((c) => commitRow(repo, c))))}
${diffView(repo, files, { ctxTag: `${baseSha}:${headSha}`, viewNewRef: headSha, viewOldRef: from, langForFile: (fpath) => hljsLangForFile(fpath) })}`;
  return repoLayout(state, repo, 'Compare', 'code', body);
}
