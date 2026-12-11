/** DiffView: summary, file list, per-file hunks (unified/split). */
import type { Repo } from '../../context';
import { html, raw, icon, escapeHtml } from '../html';
import { escapeRepoId, shortenHome } from '../../git/repo';
import type { DiffFile } from '../../git/diff';
import { copyButton, encodeRef } from './common';

/** Status letter color class. */
function statusClass(s: string): string {
  return s === 'A' ? 'add' : s === 'D' ? 'del' : s === 'R' || s === 'C' ? 'ren' : 'mod';
}

/** Diff summary line. */
export function diffSummary(files: DiffFile[]): ReturnType<typeof html> {
  const added = files.reduce((a, f) => a + Math.max(0, f.added), 0);
  const deleted = files.reduce((a, f) => a + Math.max(0, f.deleted), 0);
  return html`<div class="diffsummary"><strong>${files.length} file${files.length === 1 ? '' : 's'} changed</strong> <span class="add">+${added}</span> <span class="del">−${deleted}</span></div>`;
}

/** Per-file diff block. */
export function diffFileBlock(repo: Repo, f: DiffFile, ctxTag: string, split: boolean, viewNewRef: string | null, viewOldRef: string | null): ReturnType<typeof html> {
  const base = `/${escapeRepoId(repo.id)}`;
  const enc = (p: string): string => p.split('/').map(encodeURIComponent).join('/');
  const rename = f.status === 'R' && f.oldPath !== f.newPath
    ? html`${f.oldPath} → ${f.newPath} <span class="muted">(${f.similarity}%)</span>`
    : html`${f.newPath || f.oldPath}`;
  const modeChange = f.oldMode && f.newMode && f.oldMode !== f.newMode ? html` <span class="badge">mode ${f.oldMode} → ${f.newMode}</span>` : '';
  const isSubmodule = f.oldMode === '160000' || f.newMode === '160000';
  let body: ReturnType<typeof html>;
  if (isSubmodule) {
    body = html`<div class="diffbody muted">Submodule pointer: <code>${f.oldSha.slice(0, 7)} → ${f.newSha.slice(0, 7)}</code></div>`;
  } else if (f.binary) {
    body = html`<div class="diffbody muted">Binary file not shown (${f.oldSha ? f.oldSha.slice(0, 7) : ''} → ${f.newSha ? f.newSha.slice(0, 7) : ''})</div>`;
  } else if (f.truncated) {
    body = html`<div class="diffbody muted">Diff too large to show inline. <a href="${base}/-/commit/${ctxTag}.diff">Download diff</a></div>`;
  } else if (split) {
    body = splitBody(f);
  } else {
    body = unifiedBody(f);
  }
  const viewLinks: Array<ReturnType<typeof html>> = [];
  if (viewNewRef) viewLinks.push(html`<a class="btn small" href="${base}/-/blob/${encodeRef(viewNewRef)}/${enc(f.newPath)}">View file</a>`);
  if (viewOldRef && f.oldPath) viewLinks.push(html`<a class="btn small" href="${base}/-/blob/${encodeRef(viewOldRef)}/${enc(f.oldPath)}">View old</a>`);
  const diskPath = repo.worktreePath ? `${repo.worktreePath}/${f.newPath || f.oldPath}` : '';
  return html`<section class="difffile" id="diff-${escapeHtml((f.newPath || f.oldPath).replace(/[^\w.-]+/g, '-'))}">
<details open class="diffbox" data-diff-file>
<summary class="diffhead">
<span class="badge status-${statusClass(f.status)}">${f.status}</span>
<span class="diffpath">${rename}</span>${modeChange}
<span class="add">+${Math.max(0, f.added)}</span> <span class="del">−${Math.max(0, f.deleted)}</span>
<label class="viewedlabel"><input type="checkbox" data-viewed="${ctxTag}:${f.newPath || f.oldPath}"> viewed</label>
${viewLinks}
${diskPath ? copyButton(diskPath, '') : ''}
<span class="muted small">${icon('file')} ${shortenHome(diskPath)}</span>
</summary>
${body}
</details>
</section>`;
}

function unifiedBody(f: DiffFile): ReturnType<typeof html> {
  const rows: Array<ReturnType<typeof html>> = [];
  for (const h of f.hunks) {
    rows.push(raw(`<tr class="hunkhead"><td colspan="3">${escapeHtml(h.header)}${h.context ? ' ' + escapeHtml(h.context.trim()) : ''}</td></tr>`));
    for (const l of h.lines) {
      const cls = l.kind === 'add' ? 'addline' : l.kind === 'del' ? 'delline' : 'ctxline';
      const sign = l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ' ';
      rows.push(html`<tr class="${cls}"><td class="lineno">${l.oldNo || ''}</td><td class="lineno">${l.newNo || ''}</td><td class="difftext" data-line>${sign} ${l.text}</td></tr>`);
    }
  }
  // Embedded sequences for client highlighting: old-side and new-side texts.
  const oldSeq: string[] = []; const newSeq: string[] = [];
  for (const h of f.hunks) for (const l of h.lines) {
    if (l.kind !== 'add') oldSeq.push(l.text);
    if (l.kind !== 'del') newSeq.push(l.text);
  }
  // Script-JSON payload: do not HTML-escape (script data is not entity-decoded); encode '<' as \u003c.
  const payload = JSON.stringify({ old: oldSeq, new: newSeq }).replace(/</g, '\u003c');
  return html`<div class="diffbody"><table class="diffcode"><tbody>${rows}</tbody></table><script type="application/json" class="diff-src">${raw(payload)}</script></div>`;
}

function splitBody(f: DiffFile): ReturnType<typeof html> {
  const rows: Array<ReturnType<typeof html>> = [];
  for (const h of f.hunks) {
    rows.push(raw(`<tr class="hunkhead"><td colspan="4">${escapeHtml(h.header)}</td></tr>`));
    // Pair consecutive del/add runs.
    let i = 0;
    const lines = h.lines;
    while (i < lines.length) {
      const l = lines[i];
      if (l.kind === 'context') {
        rows.push(html`<tr class="ctxline"><td class="lineno">${l.oldNo}</td><td class="difftext">${l.text}</td><td class="lineno">${l.newNo}</td><td class="difftext">${l.text}</td></tr>`);
        i++;
      } else {
        const dels: typeof lines = []; const adds: typeof lines = [];
        while (i < lines.length && lines[i].kind === 'del') { dels.push(lines[i]); i++; }
        while (i < lines.length && lines[i].kind === 'add') { adds.push(lines[i]); i++; }
        const n = Math.max(dels.length, adds.length, 1);
        for (let k = 0; k < n; k++) {
          const d = dels[k]; const a = adds[k];
          rows.push(html`<tr><td class="lineno ${d ? 'delline' : ''}">${d ? d.oldNo : ''}</td><td class="difftext ${d ? 'delline' : ''}">${d ? d.text : ''}</td><td class="lineno ${a ? 'addline' : ''}">${a ? a.newNo : ''}</td><td class="difftext ${a ? 'addline' : ''}">${a ? a.text : ''}</td></tr>`);
        }
      }
    }
  }
  return html`<div class="diffbody"><table class="diffcode split"><tbody>${rows}</tbody></table></div>`;
}

/** Full DiffView with file tree. */
export function diffView(repo: Repo, files: DiffFile[], opts: { ctxTag: string; split?: boolean; whitespace?: boolean; viewNewRef?: string | null; viewOldRef?: string | null; basePath?: string } ): ReturnType<typeof html> {
  const base = `/${escapeRepoId(repo.id)}`;
  void base;
  const shown = files.slice(0, 300);
  const fileList = shown.map((f) => {
    const p = f.newPath || f.oldPath;
    return html`<li><input type="checkbox" data-viewed="${opts.ctxTag}:${p}"> <span class="badge status-${statusClass(f.status)}">${f.status}</span> <a href="#diff-${escapeHtml(p.replace(/[^\w.-]+/g, '-'))}">${p}</a> <span class="add">+${Math.max(0, f.added)}</span><span class="del">−${Math.max(0, f.deleted)}</span></li>`;
  });
  const controls = html`<div class="diffcontrols">
<span class="toolgroup"><a class="btn small" href="?${new URLSearchParams({ ...(opts.split ? {} : { split: '1' }), ...(opts.whitespace ? { w: '1' } : {}) }).toString()}">${opts.split ? 'Unified view' : 'Split view'}</a>
<a class="btn small" href="?${new URLSearchParams({ ...(opts.split ? { split: '1' } : {}), ...(opts.whitespace ? {} : { w: '1' }) }).toString()}">Ignore whitespace</a></span>
<span class="toolsep" aria-hidden="true"></span>
<span class="toolgroup"><button type="button" class="btn small" data-pane-toggle="diff-layout:no-source" aria-expanded="true">Files</button></span>
</div>`;
  return html`<div class="diffview">
${diffSummary(files)}
${controls}
<div class="difflayout" id="diff-layout" data-panes>
<aside class="diffFiles"><input type="search" placeholder="Filter changed files…" data-diff-filter aria-label="Filter changed files"><ul class="filelist">${fileList}</ul>${files.length > 300 ? html`<div class="muted">Showing first 300 of ${files.length} files.</div>` : ''}</aside>
<div class="diffmain">${shown.map((f) => diffFileBlock(repo, f, opts.ctxTag, opts.split ?? false, opts.viewNewRef ?? null, opts.viewOldRef ?? null))}</div>
</div>
<div class="panebottom"><span class="muted small" data-viewed-progress>0 / ${shown.length} viewed</span><span class="muted small">${files.length > 300 ? `Showing first 300 of ${files.length} files.` : ''}</span></div>
</div>`;
}
