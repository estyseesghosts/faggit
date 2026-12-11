/** DiffView: summary, file list, per-file hunks (unified/split). */
import type { Repo } from '../../context';
import { html, encodePath, icon, scriptJson, type Html } from '../html';
import { escapeRepoId, shortenHome } from '../../git/repo';
import type { DiffFile } from '../../git/diff';
import { copyButton, encodeRef } from './common';

/** Status letter color class. */
function statusClass(s: string): string {
  return s === 'A' ? 'add' : s === 'D' ? 'del' : s === 'R' || s === 'C' ? 'ren' : 'mod';
}

/**
 * Anchor id for a file's diff section, unique per position in the file
 * list: `a/b.ts` and `a-b.ts` slugify identically, so the index
 * disambiguates them (and identical paths cannot occur twice anyway).
 */
export function diffId(path: string, index: number): string {
  // Escape '-' as '--' before collapsing other separators to '-', so
  // `a/b.ts` and `a-b.ts` already differ; the index guarantees uniqueness
  // for any remaining slug collisions within one diff.
  const slug = path.replace(/-/g, '--').replace(/[^\w.-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'file';
  return `diff-${slug}-${index}`;
}

/** Diff summary line. */
export function diffSummary(files: DiffFile[]): Html {
  const added = files.reduce((a, f) => a + Math.max(0, f.added), 0);
  const deleted = files.reduce((a, f) => a + Math.max(0, f.deleted), 0);
  return html`<div class="diffsummary"><strong>${files.length} file${
    files.length === 1 ? '' : 's'} changed</strong>
<span class="add">+${added}</span> <span class="del">−${deleted}</span></div>`;
}

/**
 * Per-file diff block. `lang` is the hljs language for the file, embedded
 * in the highlighting payload; `index` is the file's position in the diff
 * list and disambiguates its anchor id (see `diffId`).
 */
export function diffFileBlock(
  repo: Repo, f: DiffFile, ctxTag: string, split: boolean,
  viewNewRef: string | null, viewOldRef: string | null,
  lang = '', index = 0,
): Html {
  const base = `/${escapeRepoId(repo.id)}`;
  const path = f.newPath || f.oldPath;
  const rename = f.status === 'R' && f.oldPath !== f.newPath
    ? html`${f.oldPath} → ${f.newPath} <span class="muted">(${f.similarity}%)</span>`
    : html`${path}`;
  const modeChange = f.oldMode && f.newMode && f.oldMode !== f.newMode
    ? html` <span class="badge">mode ${f.oldMode} → ${f.newMode}</span>`
    : '';
  const isSubmodule = f.oldMode === '160000' || f.newMode === '160000';
  let body: Html;
  if (isSubmodule) {
    body = html`<div class="diffbody muted">Submodule pointer:
<code>${f.oldSha.slice(0, 7)} → ${f.newSha.slice(0, 7)}</code></div>`;
  } else if (f.binary) {
    body = html`<div class="diffbody muted">Binary file not shown
(${f.oldSha ? f.oldSha.slice(0, 7) : ''} → ${f.newSha ? f.newSha.slice(0, 7) : ''})</div>`;
  } else if (f.truncated) {
    body = html`<div class="diffbody muted">Diff too large to show inline.
<a href="${base}/-/commit/${ctxTag}.diff">Download diff</a></div>`;
  } else if (split) {
    body = splitBody(f, lang);
  } else {
    body = unifiedBody(f, lang);
  }
  const viewLinks: Html[] = [];
  if (viewNewRef) {
    viewLinks.push(html`<a class="btn small"
href="${base}/-/blob/${encodeRef(viewNewRef)}/${encodePath(f.newPath)}">View file</a>`);
  }
  if (viewOldRef && f.oldPath) {
    viewLinks.push(html`<a class="btn small"
href="${base}/-/blob/${encodeRef(viewOldRef)}/${encodePath(f.oldPath)}">View old</a>`);
  }
  const diskPath = repo.worktreePath ? `${repo.worktreePath}/${path}` : '';
  return html`<section class="difffile" id="${diffId(path, index)}">
<details open class="diffbox" data-diff-file>
<summary class="diffhead">
<span class="badge status-${statusClass(f.status)}">${f.status}</span>
<span class="diffpath">${rename}</span>${modeChange}
<span class="add">+${Math.max(0, f.added)}</span>
<span class="del">−${Math.max(0, f.deleted)}</span>
<label class="viewedlabel"><input type="checkbox" data-viewed="${ctxTag}:${path}"> viewed</label>
${viewLinks}
${diskPath ? copyButton(diskPath, '') : ''}
<span class="muted small">${icon('file')} ${shortenHome(diskPath)}</span>
</summary>
${body}
</details>
</section>`;
}

/**
 * Highlighting payload shared by the unified and split views: the old-side
 * and new-side line sequences plus the file's language for client hljs.
 */
function diffScript(f: DiffFile, lang: string): Html {
  const oldSeq: string[] = [];
  const newSeq: string[] = [];
  for (const h of f.hunks) {
    for (const l of h.lines) {
      if (l.kind !== 'add') oldSeq.push(l.text);
      if (l.kind !== 'del') newSeq.push(l.text);
    }
  }
  return html`<script type="application/json" class="diff-src">${scriptJson(
    { old: oldSeq, new: newSeq, lang })}</script>`;
}

function unifiedBody(f: DiffFile, lang: string): Html {
  const rows: Html[] = [];
  for (const h of f.hunks) {
    rows.push(html`<tr class="hunkhead"><td colspan="3">${
      h.header}${h.context ? ' ' + h.context.trim() : ''}</td></tr>`);
    for (const l of h.lines) {
      const cls = l.kind === 'add' ? 'addline' : l.kind === 'del' ? 'delline' : 'ctxline';
      const sign = l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ' ';
      rows.push(html`<tr class="${cls}"><td class="lineno">${l.oldNo || ''}</td>
<td class="lineno">${l.newNo || ''}</td>
<td class="difftext" data-line>${sign} ${l.text}</td></tr>`);
    }
  }
  return html`<div class="diffbody"><table class="diffcode">
<thead><tr><th scope="col">Old</th><th scope="col">New</th><th scope="col">Change</th></tr></thead>
<tbody>${rows}</tbody></table>${diffScript(f, lang)}</div>`;
}

function splitBody(f: DiffFile, lang: string): Html {
  const rows: Html[] = [];
  for (const h of f.hunks) {
    rows.push(html`<tr class="hunkhead"><td colspan="4">${h.header}</td></tr>`);
    // Pair consecutive del/add runs side by side.
    let i = 0;
    const lines = h.lines;
    while (i < lines.length) {
      const l = lines[i];
      if (l.kind === 'context') {
        rows.push(html`<tr class="ctxline"><td class="lineno">${l.oldNo}</td>
<td class="difftext">${l.text}</td><td class="lineno">${l.newNo}</td>
<td class="difftext">${l.text}</td></tr>`);
        i++;
      } else {
        const dels: typeof lines = [];
        const adds: typeof lines = [];
        while (i < lines.length && lines[i].kind === 'del') { dels.push(lines[i]); i++; }
        while (i < lines.length && lines[i].kind === 'add') { adds.push(lines[i]); i++; }
        const n = Math.max(dels.length, adds.length, 1);
        for (let k = 0; k < n; k++) {
          const d = dels[k];
          const a = adds[k];
          rows.push(html`<tr><td class="lineno ${d ? 'delline' : ''}">${d ? d.oldNo : ''}</td>
<td class="difftext ${d ? 'delline' : ''}">${d ? d.text : ''}</td>
<td class="lineno ${a ? 'addline' : ''}">${a ? a.newNo : ''}</td>
<td class="difftext ${a ? 'addline' : ''}">${a ? a.text : ''}</td></tr>`);
        }
      }
    }
  }
  return html`<div class="diffbody"><table class="diffcode split">
<thead><tr><th scope="col">Old #</th><th scope="col">Old</th>
<th scope="col">New #</th><th scope="col">New</th></tr></thead>
<tbody>${rows}</tbody></table>${diffScript(f, lang)}</div>`;
}

/** Full DiffView with file tree. */
export function diffView(
  repo: Repo, files: DiffFile[],
  opts: {
    ctxTag: string; split?: boolean; whitespace?: boolean;
    viewNewRef?: string | null; viewOldRef?: string | null;
    lang?: string; langForFile?: (path: string) => string;
  },
): Html {
  const shown = files.slice(0, 300);
  const langFor = (p: string): string => opts.langForFile?.(p) ?? opts.lang ?? '';
  const fileList = shown.map((f, i) => {
    const p = f.newPath || f.oldPath;
    return html`<li><input type="checkbox" data-viewed="${opts.ctxTag}:${p}">
<span class="badge status-${statusClass(f.status)}">${f.status}</span>
<a href="#${diffId(p, i)}">${p}</a>
<span class="add">+${Math.max(0, f.added)}</span>
<span class="del">−${Math.max(0, f.deleted)}</span></li>`;
  });
  const toggleSplitQuery = new URLSearchParams({
    ...(opts.split ? {} : { split: '1' }),
    ...(opts.whitespace ? { w: '1' } : {}),
  }).toString();
  const toggleWhitespaceQuery = new URLSearchParams({
    ...(opts.split ? { split: '1' } : {}),
    ...(opts.whitespace ? {} : { w: '1' }),
  }).toString();
  const controls = html`<div class="diffcontrols">
<span class="toolgroup">
<a class="btn small" href="?${toggleSplitQuery}">${opts.split ? 'Unified view' : 'Split view'}</a>
<a class="btn small" href="?${toggleWhitespaceQuery}">Ignore whitespace</a></span>
<span class="toolsep" aria-hidden="true"></span>
<span class="toolgroup"><button type="button" class="btn small"
data-pane-toggle="diff-layout:no-source" aria-expanded="true">Files</button></span>
</div>`;
  const blocks = shown.map((f, i) => diffFileBlock(
    repo, f, opts.ctxTag, opts.split ?? false,
    opts.viewNewRef ?? null, opts.viewOldRef ?? null,
    langFor(f.newPath || f.oldPath), i,
  ));
  return html`<div class="diffview">
${diffSummary(files)}
${controls}
<div class="difflayout" id="diff-layout" data-panes>
<aside class="diffFiles"><input type="search" placeholder="Filter changed files…" data-diff-filter
aria-label="Filter changed files"><ul class="filelist">${fileList}</ul>
${files.length > 300
  ? html`<div class="muted">Showing first 300 of ${files.length} files.</div>`
  : ''}</aside>
<div class="diffmain">${blocks}</div>
</div>
<div class="panebottom"><span class="muted small" data-viewed-progress>0 / ${
  shown.length} viewed</span>
<span class="muted small">${
  files.length > 300 ? `Showing first 300 of ${files.length} files.` : ''}</span></div>
</div>`;
}
