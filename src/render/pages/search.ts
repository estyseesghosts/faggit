/** Repo search, global search. */
import type { AppState, Repo } from '../../context';
import { html, raw, escapeHtml, layout } from '../html';
import { repoLayout } from './common';
import { runGrep } from '../../git/grep';
import { defaultBranch, headInfo } from '../../git/refs';
import { escapeRepoId } from '../../git/repo';
import { encPath } from './repo';
import { encodeRef } from '../components/common';
import { repoSummary } from './home';
import { getRemotes } from '../../git/remotes';

/** Highlights query (literal) in text. */
export function highlightMatch(text: string, q: string, regex: boolean): string {
  if (!q) return escapeHtml(text);
  let pattern: RegExp;
  try { pattern = regex ? new RegExp(`(${q})`, 'gi') : new RegExp(`(${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi'); }
  catch { return escapeHtml(text); }
  const parts = text.split(pattern);
  return parts.map((part, i) => (i % 2 === 1 ? `<mark>${escapeHtml(part)}</mark>` : escapeHtml(part))).join('');
}

/** Repo search page. */
export async function repoSearchPage(state: AppState, repo: Repo, params: URLSearchParams): Promise<string> {
  const base = `/${escapeRepoId(repo.id)}`;
  const q = params.get('q') ?? '';
  const refParam = params.get('ref') ?? '';
  const isWorktree = refParam === ':worktree';
  const def = (await defaultBranch(repo)) ?? 'HEAD';
  const ref = isWorktree ? ':worktree' : (refParam || def);
  const pathParam = params.get('path') ?? '';
  const caseI = params.get('case') === '1';
  const regex = params.get('regex') === '1';
  const word = params.get('word') === '1';
  let bodyInner: ReturnType<typeof html> = html``;
  if (q) {
    const res = await runGrep(repo, {
      query: q, ref: isWorktree ? null : ref, path: pathParam || undefined,
      caseInsensitive: caseI, regex, word, untracked: isWorktree,
    });
    const byFile = new Map<string, typeof res.matches>();
    for (const m of res.matches) { const l = byFile.get(m.path) ?? []; l.push(m); byFile.set(m.path, l); }
    const groups = [...byFile.entries()].map(([file, matches]) => html`<section class="searchfile panesection">
<h3><a href="${base}/-/blob/${encodeRef(ref)}/${encPath(file)}">${file}</a> <span class="muted small">${matches.length} matches</span></h3>
${matches.map((m) => html`<div class="searchline"><code>${m.line}:${m.column}</code> <span>${raw(highlightMatch(m.text.trim(), q, regex))}</span> <a class="muted small" href="${base}/-/blob/${encodeRef(ref)}/${encPath(file)}#L${m.line}">L${m.line}</a></div>`)}
</section>`);
    bodyInner = html`<div class="muted">${res.matches.length} matches in ${byFile.size} files${res.truncated ? ' — results truncated' : ''}</div>${groups.length ? groups : html`<div class="box muted">No matches.</div>`}`;
  }
  const body = html`
<div class="pagehead"><h1>Code search</h1></div>
<form method="get" class="toolbar wrap">
<span class="toolgroup">
<label class="field grow"><span>Query:</span><input name="q" value="${escapeHtml(q)}" placeholder="Search code…" aria-label="Query"></label>
<label class="field"><span>Ref:</span><input name="ref" value="${escapeHtml(ref === ':worktree' ? ':worktree' : ref)}" placeholder="branch/sha/:worktree" aria-label="Ref"></label>
<label class="field"><span>Path:</span><input name="path" value="${escapeHtml(pathParam)}" placeholder="Path filter"></label>
</span>
<span class="toolsep" aria-hidden="true"></span>
<span class="toolgroup">
<label><input type="checkbox" name="case" value="1" ${caseI ? 'checked' : ''}> case-insensitive</label>
<label><input type="checkbox" name="regex" value="1" ${regex ? 'checked' : ''}> regex</label>
<label><input type="checkbox" name="word" value="1" ${word ? 'checked' : ''}> whole word</label>
</span>
<span class="spanauto"><button type="submit">Search</button></span>
</form>
${bodyInner}`;
  return repoLayout(state, repo, 'Search', 'search', body);
}

/** Global search page (non-streamed variant; streamed variant in router). */
export async function globalSearchPage(state: AppState, params: URLSearchParams): Promise<string> {
  const q = params.get('q') ?? '';
  const code = params.get('code') === '1';
  if (!q) {
    return layout(state, 'Search', html`<div><h1>Search</h1><form method="get" action="/_/search" class="toolbar"><label class="field grow"><span>Search:</span><input name="q" type="search" placeholder="Repositories and (with code=1) code…"></label><label><input type="checkbox" name="code" value="1"> Search code too</label><button type="submit">Search</button></form></div>`);
  }
  // Repo matches
  const repoHits: Array<{ repo: Repo; why: string }> = [];
  for (const repo of state.repos) {
    const summary = await repoSummary(state, repo).catch(() => null);
    const remotes = await getRemotes(repo, state.config.hostMap).catch(() => []);
    const text = `${repo.id} ${repo.name} ${summary?.description ?? ''} ${(summary?.topics ?? []).join(' ')} ${remotes.map((r) => r.redactedFetch).join(' ')}`.toLowerCase();
    if (text.includes(q.toLowerCase())) repoHits.push({ repo, why: summary?.description ?? '' });
  }
  let codeSection: ReturnType<typeof html> = html``;
  if (code) {
    const chunks: Array<ReturnType<typeof html>> = [];
    let total = 0;
    const start = Date.now();
    for (const repo of state.repos) {
      if (Date.now() - start > 15000 || total >= 2000) break;
      const head = await headInfo(repo);
      const ref = head.branch ?? 'HEAD';
      const res = await runGrep(repo, { query: q, ref }).catch(() => ({ matches: [], truncated: false }));
      if (res.matches.length) {
        total += res.matches.length;
        const byFile = new Map<string, typeof res.matches>();
        for (const m of res.matches) { const l = byFile.get(m.path) ?? []; l.push(m); byFile.set(m.path, l); }
        chunks.push(html`<section class="panesection"><h3><a href="/${escapeRepoId(repo.id)}">${repo.id}</a></h3>${[...byFile.entries()].slice(0, 20).map(([file, ms]) => html`<div><a href="/${escapeRepoId(repo.id)}/-/blob/${encodeRef(ref)}/${encPath(file)}">${file}</a> ${ms.slice(0, 5).map((m) => html`<div class="searchline"><code>${m.line}</code> ${raw(highlightMatch(m.text.trim(), q, false))}</div>`)}</div>`)}</section>`);
      }
    }
    codeSection = html`<h2>Code results (${total})</h2>${chunks.length ? chunks : html`<div class="box muted">No code matches.</div>`}`;
  }
  const body = html`
<div class="pagehead"><h1>Search: ${escapeHtml(q)}</h1></div>
<form method="get" class="toolbar"><label class="field grow"><span>Search:</span><input name="q" value="${escapeHtml(q)}"></label><label><input type="checkbox" name="code" value="1" ${code ? 'checked' : ''}> code</label><button type="submit">Search</button></form>
<h2>Repositories (${repoHits.length})</h2>
${repoHits.length ? html`<div>${repoHits.map((h) => html`<div class="tablerow"><a href="/${escapeRepoId(h.repo.id)}"><strong>${h.repo.id}</strong></a> <span class="muted">${h.why}</span></div>`)}</div>` : html`<div class="box muted">No repositories match.</div>`}
${codeSection}`;
  return layout(state, 'Search', body);
}
