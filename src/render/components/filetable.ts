/** File table for tree views. */
import type { Repo } from '../../context';
import { html, raw, icon, encodePath, type Html } from '../html';
import { escapeRepoId } from '../../git/repo';
import type { TreeEntry } from '../../git/tree';
import { timeEl } from '../time';
import { encodeRef } from './common';
import type { EntryCommit } from '../../git/log';

/** Entry icon name by type. */
export function entryIcon(e: { type: string }): string {
  if (e.type === 'dir') return 'folder';
  if (e.type === 'symlink') return 'symlink';
  if (e.type === 'submodule') return 'repo';
  return 'file';
}

/** Natural case-insensitive sort: dirs first, then numeric-aware names. */
export function sortEntries<T extends { type: string; name: string }>(entries: T[]): T[] {
  return [...entries].sort((a, b) => {
    const ad = a.type === 'dir' ? 0 : 1;
    const bd = b.type === 'dir' ? 0 : 1;
    if (ad !== bd) return ad - bd;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });
}

/**
 * View-model fields layered onto a tree entry by the caller when building
 * rows for `fileTable` (working-tree state, nested-repo link, mtime).
 * Kept separate from `TreeEntry` so git-layer types stay view-free.
 */
export interface FileRowView {
  diskState?: string;
  deleted?: boolean;
  state?: string;
  isNestedRepo?: boolean;
  childRepoId?: string;
  mtime?: number;
}

/** A tree entry plus the view fields needed to render its row. */
export type FileRow = TreeEntry & FileRowView;

/** FileTable component. */
export function fileTable(
  repo: Repo, ref: string, dirPath: string, entries: FileRow[],
  opts: {
    lastCommits?: Map<string, EntryCommit> | null; fragUrl?: string; showMtime?: boolean;
  } = {},
): Html {
  const base = `/${escapeRepoId(repo.id)}`;
  const rows: Html[] = [];
  if (dirPath) {
    const parent = dirPath.includes('/') ? dirPath.split('/').slice(0, -1).join('/') : '';
    rows.push(html`<tr class="tablerow parentrow"><td>${icon('folder')}</td>
<td><a href="${base}/-/tree/${encodeRef(ref)}/${parent ? encodePath(parent) : ''}">..</a></td>
<td class="muted">…</td><td></td></tr>`);
  }
  for (const e of entries) {
    const isDir = e.type === 'dir';
    const href = e.isNestedRepo && e.childRepoId
      ? `/${escapeRepoId(e.childRepoId)}`
      : isDir
        ? `${base}/-/tree/${encodeRef(ref)}/${encodePath(e.path)}`
        : `${base}/-/blob/${encodeRef(ref)}/${encodePath(e.path)}`;
    let lc = html`<span class="muted">—</span>`;
    let dateCell: Html = lc;
    if (opts.lastCommits) {
      const c = opts.lastCommits.get(e.name);
      if (c) {
        lc = html`<a href="${base}/-/commit/${c.sha}">${c.subject}</a>`;
        dateCell = timeEl(c.date);
      }
    } else if (opts.fragUrl) {
      lc = raw(`<span class="muted">…</span>`);
      dateCell = lc;
    }
    // "clean on disk" is the default; labelling every row with it is noise.
    const badge = e.diskState && e.diskState !== 'clean on disk'
      ? html` <a class="badge diskstate"
href="${base}/-/tree/%3Aworktree/${encodePath(e.path)}">${e.diskState}</a>`
      : '';
    const repoBadge = e.isNestedRepo ? html` <span class="badge kind">repo</span>` : '';
    const subInfo = e.type === 'submodule' && e.oid
      ? html` <code class="muted">@ ${e.oid.slice(0, 7)}</code>`
      : '';
    const linkTarget = e.type === 'symlink' && e.target
      ? html` <span class="muted">→ ${e.target}</span>`
      : '';
    const nameCell = e.deleted
      ? html`<s><a href="${href}">${e.name}</a></s>`
      : html`<a href="${href}">${e.name}</a>`;
    const timeCell = opts.showMtime && e.mtime ? timeEl(Math.floor(e.mtime / 1000)) : dateCell;
    rows.push(html`<tr class="tablerow" data-entry="${e.name}">
<td>${icon(entryIcon(e))}</td>
<td>${nameCell}${repoBadge}${badge}${subInfo}${linkTarget}</td>
<td class="lastcommit" data-lc>${
  opts.showMtime ? html`<span class="muted">${e.state ?? ''}</span>` : lc}</td>
<td class="lastdate" data-date>${timeCell}</td>
</tr>`);
  }
  const fragRow = opts.fragUrl && !opts.lastCommits && !opts.showMtime
    ? html`<div class="frag" data-frag="${opts.fragUrl}" data-frag-patch="lastcommits"><a href="${opts.fragUrl}">Load last-commit info</a></div>`
    : '';
  const middleHeader = opts.showMtime ? 'State' : 'Last commit';
  const dateHeader = opts.showMtime ? 'Modified' : 'Date';
  return html`<div class="box filetablewrap"><table class="filetable">
<thead><tr><th scope="col"><span class="sr-only">Type</span></th><th scope="col">Name</th>
<th scope="col">${middleHeader}</th><th scope="col">${dateHeader}</th></tr></thead>
<tbody>${rows}</tbody></table></div>${fragRow}`;
}
