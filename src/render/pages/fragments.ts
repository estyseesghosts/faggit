/** Fragment endpoints: lastcommits, tree sidebar, contained, lines, files json, load diff, codefreq. */
import type { AppState, Repo } from '../../context';
import { html, raw, escapeHtml } from '../html';
import { lastCommitPerEntry } from '../../git/log';
import { listTree, listWorktreeTree, listAllFiles } from '../../git/tree';
import { containingRefs, verifyCommit } from '../../git/refs';
import { readBlobByOid } from '../../git/blob';
import { decodeText } from '../../git/blob';
import { escapeRepoId } from '../../git/repo';
import { encPath } from './repo';
import { encodeRef } from '../components/common';
import { entryIcon, sortEntries } from '../components/filetable';
import { diffCommit } from '../../git/diff';
import { diffFileBlock } from '../components/diffview';
import { codeFrequencyFragment } from './insights';
import { getStatus, statusForPath } from '../../git/status';
import { join } from 'node:path';
import { validateWorktreePath } from '../../fs/worktree';
import { runGit } from '../../git/exec';
import { targetOf } from '../../git/repo';

/** lastcommits fragment HTML. */
export async function lastCommitsFragment(repo: Repo, ref: string, dirPath: string): Promise<string> {
  const entries = await listTree(repo, ref, dirPath);
  const entry = await lastCommitPerEntry(repo, ref, dirPath, entries.map((e) => e.name));
  const base = `/${escapeRepoId(repo.id)}`;
  const rows = sortEntries(entries).map((e) => {
    const c = entry.get(e.name);
    const href = e.type === 'dir' ? `${base}/-/tree/${encodeRef(ref)}/${encPath(e.path)}` : `${base}/-/blob/${encodeRef(ref)}/${encPath(e.path)}`;
    return `<tr class="tablerow"><td>${entryIcon(e)}</td><td><a href="${href}">${escapeHtml(e.name)}</a></td><td class="lastcommit">${c ? `<a href="${base}/-/commit/${c.sha}">${escapeHtml(c.subject)}</a>` : '<span class="muted">—</span>'}</td></tr>`;
  });
  return `<table class="filetable"><tbody>${rows.join('') || '<tr><td class="muted">Empty directory</td></tr>'}</tbody></table>`;
}

/** Tree sidebar fragment (one directory). */
export async function treeFragment(state: AppState, repo: Repo, ref: string, dirPath: string): Promise<string> {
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
    const href = e.type === 'dir' ? `${base}/-/tree/${encodeRef(ref)}/${encPath(e.path)}` : `${base}/-/blob/${encodeRef(ref)}/${encPath(e.path)}`;
    void state;
    return `<li class="treeitem ${e.type === 'dir' ? 'treedir' : ''}"><a href="${href}">${entryIcon(e.type === 'dir' ? { type: 'dir' } : { type: 'file' }) === 'folder' ? '📁' : '📄'} ${escapeHtml(e.name)}</a></li>`;
  });
  return `<ul class="tree">${items.join('') || '<li class="muted">Empty</li>'}</ul>`;
}

/** Contained-in fragment. */
export async function containedFragment(repo: Repo, sha: string): Promise<string> {
  const refs = await containingRefs(repo, sha, 50);
  if (refs.length === 0) return '<span class="muted">not on any branch</span>';
  return refs.map((r) => `<span class="badge">${escapeHtml(r.replace(/^refs\/(heads|tags)\//, ''))}</span>`).join(' ');
}

/** Expand-context lines fragment: lines from blob by range. */
export async function linesFragment(repo: Repo, oid: string, from: number, to: number): Promise<string> {
  if (!/^[0-9a-f]{4,64}$/.test(oid)) return '<div class="muted">Invalid blob.</div>';
  const bytes = await readBlobByOid(repo, oid);
  if (!bytes) return '<div class="muted">Blob not available locally.</div>';
  const text = decodeText(bytes).text;
  const all = text.split('\n');
  const slice = all.slice(Math.max(0, from - 1), Math.max(from, to));
  return slice.map((l, i) => `<div class="expandline"><span class="lineno">${from + i}</span> <span>${escapeHtml(l)}</span></div>`).join('');
}

/** Files JSON for finder. */
export async function filesJson(repo: Repo, ref: string): Promise<string> {
  const isWorktree = ref === ':worktree';
  let names: string[] = [];
  if (isWorktree) {
    const wt = await listWorktreeTree(repo, '', false);
    // Recursive via ls-files
    const r = await runGit(targetOf(repo), ['ls-files', '-z', '--cached', '--', '.']);
    const r2 = await runGit(targetOf(repo), ['ls-files', '-z', '--others', '--exclude-standard', '--', '.']);
    const set = new Set<string>();
    for (const t of [r.text, r2.text]) for (const p of t.split('\x00')) if (p) set.add(p);
    names = [...set];
    void wt;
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

void join; void statusForPath; void getStatus; void validateWorktreePath;
