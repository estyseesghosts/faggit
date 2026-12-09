/** File table for tree views. */
import type { Repo } from '../../context';
import { html, raw, icon } from '../html';
import { escapeRepoId } from '../../git/repo';
import type { TreeEntry } from '../../git/tree';
import { timeEl } from '../time';
import { frag, encodeRef } from './common';
import type { EntryCommit } from '../../git/log';

/** Entry icon name by type. */
export function entryIcon(e: { type: string }): string {
  if (e.type === 'dir') return 'folder';
  if (e.type === 'symlink') return 'symlink';
  if (e.type === 'submodule') return 'repo';
  return 'file';
}

/** Natural case-insensitive sort: dirs first. */
export function sortEntries<T extends { type: string; name: string }>(entries: T[]): T[] {
  return [...entries].sort((a, b) => {
    const ad = a.type === 'dir' ? 0 : 1; const bd = b.type === 'dir' ? 0 : 1;
    if (ad !== bd) return ad - bd;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });
}

interface FileRow extends TreeEntry { diskState?: string; deleted?: boolean; state?: string; isNestedRepo?: boolean; childRepoId?: string; mtime?: number; }

/** FileTable component. */
export function fileTable(
  repo: Repo, ref: string, dirPath: string, entries: FileRow[],
  opts: { lastCommits?: Map<string, EntryCommit> | null; fragUrl?: string; showMtime?: boolean } = {},
): ReturnType<typeof html> {
  const base = `/${escapeRepoId(repo.id)}`;
  const encPath = (p: string): string => p.split('/').map(encodeURIComponent).join('/');
  const rows: Array<ReturnType<typeof html>> = [];
  if (dirPath) {
    const parent = dirPath.includes('/') ? dirPath.split('/').slice(0, -1).join('/') : '';
    rows.push(html`<tr class="tablerow parentrow"><td>${icon('folder')}</td><td><a href="${base}/-/tree/${encodeRef(ref)}/${parent ? encPath(parent) : ''}">..</a></td><td class="muted">…</td><td></td></tr>`);
  }
  for (const e of entries) {
    const isDir = e.type === 'dir';
    const href = e.isNestedRepo && e.childRepoId
      ? `/${escapeRepoId(e.childRepoId)}`
      : isDir
        ? `${base}/-/tree/${encodeRef(ref)}/${encPath(e.path)}`
        : `${base}/-/blob/${encodeRef(ref)}/${encPath(e.path)}`;
    let lc = html`<span class="muted">—</span>`;
    if (opts.lastCommits) {
      const c = opts.lastCommits.get(e.name);
      if (c) lc = html`<a href="${base}/-/commit/${c.sha}">${c.subject}</a>`;
    } else if (opts.fragUrl) {
      lc = raw(`<span class="muted">…</span>`);
    }
    const badge = e.diskState ? html` <a class="badge diskstate" href="${base}/-/tree/%3Aworktree/${encPath(e.path)}">${e.diskState}</a>` : '';
    const repoBadge = e.isNestedRepo ? html` <span class="badge kind">repo</span>` : '';
    const subInfo = e.type === 'submodule' && e.oid ? html` <code class="muted">@ ${e.oid.slice(0, 7)}</code>` : '';
    const linkTarget = e.type === 'symlink' && e.target ? html` <span class="muted">→ ${e.target}</span>` : '';
    const nameCell = e.deleted
      ? html`<s><a href="${href}">${e.name}</a></s>`
      : html`<a href="${href}">${e.name}</a>`;
    const timeCell = opts.showMtime && e.mtime ? raw(timeEl(Math.floor(e.mtime / 1000))) : lc;
    rows.push(html`<tr class="tablerow">
<td>${icon(entryIcon(e))}</td>
<td>${nameCell}${repoBadge}${badge}${subInfo}${linkTarget}</td>
<td class="lastcommit">${opts.showMtime ? html`<span class="muted">${e.state ?? ''}</span>` : lc}</td>
<td class="lastdate">${timeCell}</td>
</tr>`);
  }
  const fragRow = opts.fragUrl && !opts.lastCommits && !opts.showMtime
    ? html`<div class="fragwrap">${frag(opts.fragUrl, 'Load last-commit info')}</div>`
    : '';
  return html`<div class="box filetablewrap"><table class="filetable"><tbody>${rows}</tbody></table></div>${fragRow}`;
}
