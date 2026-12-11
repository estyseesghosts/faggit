/** Fragment endpoints: lastcommits, tree sidebar, contained, lines, files json, load diff, codefreq. */
import type { AppState, Repo } from '../../context';
import { html, encodePath } from '../html';
import { lastCommitPerEntry } from '../../git/log';
import { listTree, listWorktreeTree, listAllFiles } from '../../git/tree';
import { containingRefs } from '../../git/refs';
import { readBlobByOid } from '../../git/blob';
import { decodeText } from '../../git/blob';
import { escapeRepoId } from '../../git/repo';
import { encodeRef } from '../components/common';
import { entryIcon, sortEntries } from '../components/filetable';
import { diffCommit } from '../../git/diff';
import { diffFileBlock } from '../components/diffview';
import { codeFrequencyFragment } from './insights';
import { runGit } from '../../git/exec';
import { targetOf } from '../../git/repo';

/** lastcommits fragment HTML. */
export async function lastCommitsFragment(repo: Repo, ref: string, dirPath: string): Promise<string> {
  const entries = await listTree(repo, ref, dirPath);
  const entry = await lastCommitPerEntry(repo, ref, dirPath, entries.map((e) => e.name));
  const base = `/${escapeRepoId(repo.id)}`;
  const rows = sortEntries(entries).map((e) => {
    const c = entry.get(e.name);
    const href = e.type === 'dir' ? `${base}/-/tree/${encodeRef(ref)}/${encodePath(e.path)}` : `${base}/-/blob/${encodeRef(ref)}/${encodePath(e.path)}`;
    return html`<tr class="tablerow"><td>${entryIcon(e)}</td><td><a href="${href}">${e.name}</a></td><td class="lastcommit">${c ? html`<a href="${base}/-/commit/${c.sha}">${c.subject}</a>` : html`<span class="muted">—</span>`}</td></tr>`;
  });
  const body = rows.length ? rows : [html`<tr><td class="muted">Empty directory</td></tr>`];
  return html`<table class="filetable"><tbody>${body}</tbody></table>`.value;
}

/** Tree sidebar fragment (one directory). */
export async function treeFragment(_state: AppState, repo: Repo, ref: string, dirPath: string): Promise<string> {
  const isWorktree = ref === ':worktree';
  const base = `/${escapeRepoId(repo.id)}`;
  let entries: Array<{ name: string; path: string; type: string }> = [];
  if (isWorktree) {
    const wt = await listWorktreeTree(repo, dirPath, false);
    entries = wt.map((e) => ({ name: e.name, path: e.path, type: e.type }));
  } else {
    const t = await listTree(repo, ref, dirPath);
    entries = t.map((e) => ({ name: e.name, path: e.path, type: e.type }));
  }
  entries = sortEntries(entries);
  const items = entries.map((e) => {
    const href = e.type === 'dir' ? `${base}/-/tree/${encodeRef(ref)}/${encodePath(e.path)}` : `${base}/-/blob/${encodeRef(ref)}/${encodePath(e.path)}`;
    return html`<li class="treeitem ${e.type === 'dir' ? 'treedir' : ''}"><a href="${href}">${entryIcon(e.type === 'dir' ? { type: 'dir' } : { type: 'file' }) === 'folder' ? '📁' : '📄'} ${e.name}</a></li>`;
  });
  const body = items.length ? items : [html`<li class="muted">Empty</li>`];
  return html`<ul class="tree">${body}</ul>`.value;
}

/** Contained-in fragment. */
export async function containedFragment(repo: Repo, sha: string): Promise<string> {
  const refs = await containingRefs(repo, sha, 50);
  if (refs.length === 0) return '<span class="muted">not on any branch</span>';
  return html`${refs.map((r, i) => html`${i > 0 ? ' ' : ''}<span class="badge">${r.replace(/^refs\/(heads|tags)\//, '')}</span>`)}`.value;
}

/** Expand-context lines fragment: lines from blob by range. */
export async function linesFragment(repo: Repo, oid: string, from: number, to: number): Promise<string> {
  if (!/^[0-9a-f]{4,64}$/.test(oid)) return '<div class="muted">Invalid blob.</div>';
  const bytes = await readBlobByOid(repo, oid);
  if (!bytes) return '<div class="muted">Blob not available locally.</div>';
  const text = decodeText(bytes).text;
  const all = text.split('\n');
  const slice = all.slice(Math.max(0, from - 1), Math.max(from, to));
  return html`${slice.map((l, i) => html`<div class="expandline"><span class="lineno">${from + i}</span> <span>${l}</span></div>`)}`.value;
}

/** Files JSON for finder. */
export async function filesJson(repo: Repo, ref: string): Promise<string> {
  const isWorktree = ref === ':worktree';
  let names: string[] = [];
  if (isWorktree) {
    // Recursive via ls-files
    const r = await runGit(targetOf(repo), ['ls-files', '-z', '--cached', '--', '.']);
    const r2 = await runGit(targetOf(repo), ['ls-files', '-z', '--others', '--exclude-standard', '--', '.']);
    const set = new Set<string>();
    for (const t of [r.text, r2.text]) for (const p of t.split('\x00')) if (p) set.add(p);
    names = [...set];
  } else {
    const all = await listAllFiles(repo, ref);
    names = all.map((f) => f.path);
  }
  return JSON.stringify({ files: names });
}

/** Load-diff fragment for one file. */
export async function loadDiffFragment(state: AppState, repo: Repo, sha: string, path: string): Promise<string> {
  const files = await diffCommit(repo, sha, { maxDiffBytes: state.config.maxDiffBytes });
  const f = files.find((x) => x.newPath === path || x.oldPath === path);
  if (!f) return '<div class="muted">File not in diff.</div>';
  // Render body only via block (includes header).
  return diffFileBlock(repo, f, sha, false, sha, null).value;
}

/** Code frequency fragment wrapper. */
export async function codeFreqFragmentHtml(repo: Repo, ref: string): Promise<string> {
  return codeFrequencyFragment(repo, ref);
}

