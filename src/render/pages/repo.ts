/** Repo home, tree, blob, raw helpers, blame pages. */
import { isJjRepo, type AppState, type Repo } from '../../context';
import { html, raw, safeUrl, encodePath } from '../html';
import { repoLayout, repoPathItems, refData, refSelectorFor, diskBadgeFor, type RefData } from './common';
import { pathBar, copyButton, refSelector, breadcrumbs, banner, avatar, languageBar, frag, kindBadges, remoteBadges, encodeRef, jjCommitBadges } from '../components/common';
import { jjCommitMeta, jjStatusText, resolveJjRev, type JjCommitMeta } from '../../jj/meta';
import { fileTable, sortEntries, type FileRow } from '../components/filetable';
import { codeView } from '../components/codeview';
import { blameView } from '../components/blameview';
import { listTree, listWorktreeTree, listAllFiles } from '../../git/tree';
import { headInfo, verifyCommit, aheadBehind, listRefs, type HeadState } from '../../git/refs';
import { getCommit, countCommits, lastCommitTouching, type CommitInfo } from '../../git/log';
import { readBlobAt, readBlobByOid, blobOidAt, isBinary, parseLfsPointer, lfsObjectPath, decodeText, objectLocation } from '../../git/blob';
import { repoMetadata, countObjects, type RepoMetadata } from '../../git/meta';
import { approxBytes } from '../../cache';
import { contributors, computeLanguages } from '../../git/stats';
import { webUrls } from '../../git/remotes';
import { getStatus, statusForPath } from '../../git/status';
import { blame } from '../../git/blame';
import { renderMarkdown } from '../markdown';
import { relTime, fmtBytes, shortSha } from '../time';
import { escapeRepoId, shortenHome } from '../../git/repo';
import { validateWorktreePath, readWorktreeFile } from '../../fs/worktree';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { languageForPath, languageFromShebang } from '../../git/stats';
import { runGit } from '../../git/exec';
import { targetOf } from '../../git/repo';

/**
 * Kept for existing importers (http/router); new code should import
 * `encodePath` from '../html' directly.
 */
export { encodePath as encPath };

/** Language hint for a file by extension/filename/shebang text. */
export function langForFile(path: string, text: string): string {
  const hit = languageForPath(path);
  if (hit) return hit.name.toLowerCase();
  const sh = languageFromShebang(text.slice(0, 512));
  if (sh) return sh.name.toLowerCase();
  return 'plaintext';
}

/** hljs language slug map (names -> hljs ids). */
export function hljsLang(name: string): string {
  const map: Record<string, string> = {
    typescript: 'typescript', javascript: 'javascript', python: 'python', go: 'go', rust: 'rust',
    java: 'java', c: 'c', 'c++': 'cpp', 'c#': 'csharp', ruby: 'ruby', php: 'php', shell: 'bash',
    html: 'xml', css: 'css', scss: 'scss', json: 'json', yaml: 'yaml', toml: 'ini', markdown: 'markdown',
    lua: 'lua', swift: 'swift', kotlin: 'kotlin', scala: 'scala', perl: 'perl', r: 'rscript',
    dart: 'dart', elixir: 'elixir', erlang: 'erlang', haskell: 'haskell', zig: 'zig', sql: 'sql',
    graphql: 'graphql', objectivec: 'objectivec',
  };
  return map[name.toLowerCase()] ?? 'plaintext';
}

/** hljs language slug for a file path (extension/filename, then shebang). */
export function hljsLangForFile(path: string, text = ''): string {
  return hljsLang(langForFile(path, text));
}

/** Previewable extensions. */
const MD_EXT = new Set(['md', 'markdown', 'mdx']);
const IMG_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico', 'bmp']);
const CSV_EXT = new Set(['csv', 'tsv']);
/** Max chars of a plain-text README/LICENSE panel shown inline. */
const README_PLAIN_PREVIEW_CHARS = 50000;
/** Max worktree bytes read for a README-style panel file. */
const README_WORKTREE_MAX_BYTES = 2 * 1024 * 1024;
/** Lines beyond which blame is refused. */
const BLAME_MAX_LINES = 20000;
/** Chars of an LFS pointer file shown in the not-present panel. */
const LFS_POINTER_PREVIEW_CHARS = 1000;
/** Rows shown in the CSV preview table. */
const CSV_PREVIEW_MAX_ROWS = 1000;

function extOf(p: string): string { return p.split('.').pop()?.toLowerCase() ?? ''; }

/** File-tree sidebar placeholder + filter (fragment-loaded). */
function treeSidebar(repo: Repo, ref: string, currentPath: string): ReturnType<typeof html> {
  const fragUrl = `/_/frag/tree?repo=${encodeURIComponent(repo.id)}&ref=${encodeURIComponent(ref)}&path=${encodeURIComponent(currentPath)}`;
  return html`<aside class="treesidebar">
<div class="treesidehead"><strong>Files</strong> <button type="button" class="btn small" data-pane-toggle="tree-layout:no-source" aria-expanded="true">Hide</button></div>
<input type="search" placeholder="Filter files…" data-tree-filter aria-label="Filter files">
<div class="treefragwrap">${frag(fragUrl, 'Load file tree')}</div>
</aside>`;
}

/** True for CommitInfo-shaped cache values. */
function isCommitInfo(value: unknown): value is CommitInfo {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const o = value as Record<string, unknown>;
  return typeof o['sha'] === 'string' && /^[0-9a-f]{40,64}$/.test(o['sha'])
    && typeof o['subject'] === 'string' && typeof o['authorName'] === 'string'
    && typeof o['authorEmail'] === 'string' && typeof o['committerDate'] === 'number' && Number.isFinite(o['committerDate']);
}

/** True for finite-number cache values (counts, byte totals). */
function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Latest commit for the bar, cached by commit sha (a sha's history is
 * immutable, so a ref move cannot stale the entry). `ref` is only used on a
 * cache miss, where the same git call as before runs.
 */
async function cachedLatestCommit(
  state: AppState, repo: Repo, ref: string, path: string, sha: string,
): Promise<CommitInfo | null> {
  const key = path ? `lastcommit:${repo.id}:${sha}:${path}` : `commit:${repo.id}:${sha}`;
  const hit = state.cache.getValidated(key, isCommitInfo);
  if (hit) return hit;
  const c = path ? await lastCommitTouching(repo, ref, path) : await getCommit(repo, ref);
  if (c) state.cache.set(key, c, approxBytes(c));
  return c;
}

/** Total commit count for the bar, cached by commit sha. */
async function cachedCommitCount(state: AppState, repo: Repo, ref: string, sha: string): Promise<number> {
  const key = `commitcount:${repo.id}:${sha}`;
  const hit = state.cache.getValidated(key, isFiniteNumber);
  if (hit !== undefined) return hit;
  const n = await countCommits(repo, ref);
  state.cache.set(key, n, 16);
  return n;
}

/** Resolves a jj rev (change id, bookmark, `@`…) to a commit id; falls back to the given ref. */
async function resolveJjRef(repo: Repo, ref: string): Promise<string> {
  if (!isJjRepo(repo) || ref === ':worktree' || !ref) return ref;
  try {
    return (await resolveJjRev(repo, ref)) ?? ref;
  } catch { return ref; }
}

/** True when `jj status` text reports working-copy changes (not the clean message). */
function jjStatusHasChanges(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (/Working copy changes:/.test(t)) return true;
  if (/has no changes/i.test(t)) return false;
  if (/conflicts? at the working copy/i.test(t)) return true;
  return /^[MADRC?]{1,2}\s+\S/m.test(t);
}

/** Latest commit bar. */
async function latestCommitBar(
  state: AppState, repo: Repo, ref: string, path: string, sha: string | null,
): Promise<ReturnType<typeof html>> {
  const base = `/${escapeRepoId(repo.id)}`;
  const c = sha
    ? await cachedLatestCommit(state, repo, ref, path, sha)
    : (path ? await lastCommitTouching(repo, ref, path) : await getCommit(repo, ref));
  if (!c) return html``;
  const total = sha ? await cachedCommitCount(state, repo, ref, sha) : await countCommits(repo, ref);
  let jjMeta: JjCommitMeta | undefined;
  if (isJjRepo(repo)) {
    try { jjMeta = (await jjCommitMeta(repo, [c.sha])).get(c.sha); } catch { jjMeta = undefined; }
  }
  return html`<div class="latestcommit panelead">
${avatar(c.authorEmail, c.authorName, 24)}
<div class="lcmeta">
<a href="${base}/-/commit/${c.sha}">${c.subject}</a> ${jjMeta ? jjCommitBadges(jjMeta) : ''}
<span class="muted small">${c.authorName} · <time datetime="${new Date(c.committerDate * 1000).toISOString()}">${relTime(c.committerDate)}</time></span>
</div>
<span class="muted small">${total.toLocaleString()} commits</span>
<a class="btn small" href="${base}/-/commits/${encodeRef(ref)}/${path ? encodePath(path) : ''}">History</a>
<code>${shortSha(c.sha)}</code> ${copyButton(c.sha, '')}
</div>`;
}

/** README panel tabs. `entries` are the caller's already-loaded rows for this dir. */
async function readmePanel(
  repo: Repo, ref: string, dirPath: string, isWorktree: boolean, entries: FileRow[],
): Promise<ReturnType<typeof html>> {
  const base = `/${escapeRepoId(repo.id)}`;
  const names = ['README', 'LICENSE', 'LICENCE', 'COPYING', 'CONTRIBUTING', 'CODE_OF_CONDUCT', 'SECURITY', 'CHANGELOG'];
  // Present files come from the caller's listing; committed bytes are read by
  // the entry's blob oid (no per-file rev-parse) with a readBlobAt fallback.
  // Worktree rows may include ignored files (?ignored=1); the panel never
  // showed those, so keep excluding them there.
  const present = entries.filter((e) => e.type === 'file' && (!isWorktree || e.state !== 'ignored')).map((e) => e.name);
  const committedOidByPath = new Map(entries.map((e) => [e.path, e.oid]));
  let getBytes: (p: string) => Promise<Uint8Array | null> = async (p) => {
    const oid = committedOidByPath.get(p);
    return oid ? readBlobByOid(repo, oid) : readBlobAt(repo, ref, p);
  };
  if (isWorktree) {
    getBytes = async (p) => {
      if (!repo.worktreePath) return null;
      // Listing-derived names can still traverse symlinks; validate
      // containment and read through the validated absolute path.
      const chk = await validateWorktreePath(repo, p);
      if (!chk.ok) return null;
      try { const b = await readWorktreeFile(chk.absPath, README_WORKTREE_MAX_BYTES); return b ? b.bytes : null; } catch { return null; }
    };
  }
  const found = names.map((n) => present.find((p) => p.toUpperCase() === n || p.toUpperCase().startsWith(`${n}.`))).filter((x): x is string => Boolean(x));
  if (found.length === 0) return html``;
  const panels: Array<ReturnType<typeof html>> = [];
  for (const name of found) {
    const full = dirPath ? `${dirPath}/${name}` : name;
    const bytes = await getBytes(full);
    if (!bytes) continue;
    const text = decodeText(bytes).text;
    const ext = extOf(name);
    let content: ReturnType<typeof html>;
    if (ext === 'md' || ext === 'markdown' || ext === 'mdx') {
      const md = renderMarkdown(text, (url, isImage) => {
        if (isImage) return `${base}/-/raw/${encodeRef(ref)}/${encodePath(join(dirPath, url))}`;
        return `${base}/-/tree/${encodeRef(ref)}/${encodePath(join(dirPath, url))}`;
      });
      const headings = [...text.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) => m[1].trim());
      content = html`<div class="md">${raw(md)}</div>${headings.length ? html`<details class="outline"><summary>Outline</summary><ul>${headings.map((h) => html`<li>${h}</li>`)}</ul></details>` : ''}`;
    } else {
      content = html`<pre class="readmeplain">${text.slice(0, README_PLAIN_PREVIEW_CHARS)}</pre>`;
    }
    panels.push(html`<div class="readmefile"><h3>${name}</h3>${content}</div>`);
  }
  if (panels.length === 0) return html``;
  return html`<section class="documents panesection" id="documents"><h2>Documents</h2>${panels}</section>`;
}

/** Resolved sha for a tree page (worktree uses HEAD). */
async function resolveTreeSha(
  repo: Repo, ref: string, isWorktree: boolean, head: HeadState,
): Promise<string | null> {
  if (isWorktree) return head.sha;
  // These resolve to HEAD's sha without a rev-parse spawn: HEAD verifies to
  // exactly head.sha, and a full sha equal to HEAD's verifies to itself.
  // (The branch name is NOT shortcut: git resolves a name that exists as
  // both a tag and a branch to the tag first.)
  if (head.sha && (ref === 'HEAD' || ref === head.sha)) return head.sha;
  if (ref && /^[0-9a-f]{4,64}$/.test(ref)) return verifyCommit(repo, ref).then((x) => x ?? ref);
  return verifyCommit(repo, ref);
}

/** Banner strip for the tree page. */
async function treeBanners(
  repo: Repo, base: string, isWorktree: boolean,
  head: Awaited<ReturnType<typeof headInfo>>, flags: RefData['flags'], dirtyCount: number,
): Promise<Array<ReturnType<typeof html>>> {
  const banners: Array<ReturnType<typeof html>> = [];
  const jj = isJjRepo(repo);
  if (flags.operation) banners.push(banner('warn', html`${flags.operation}`));
  if (!isWorktree && head.unborn && !repo.isBare) {
    banners.push(banner('warn', html`Empty repository — no commits yet on <strong>${head.branch ?? 'HEAD'}</strong>. Remotes and paths are shown below.`));
  }
  if (head.detached && !jj) banners.push(banner('info', html`Detached HEAD at <code>${head.sha ? shortSha(head.sha) : ''}</code>`));
  if (flags.shallow) banners.push(banner('info', html`Shallow history — older commits are not available locally.`));
  if (jj) {
    let statusText = '';
    try { statusText = await jjStatusText(repo); } catch { statusText = ''; }
    if (jjStatusHasChanges(statusText)) {
      banners.push(banner('warn', html`Working copy @ has changes - <a href="${base}/-/status">view status</a>`));
    }
  } else if (dirtyCount > 0 && !repo.isBare) {
    banners.push(banner('warn', html`${dirtyCount} uncommitted change${dirtyCount === 1 ? '' : 's'} — <a href="${base}/-/status">view status</a> · <a href="${base}/-/tree/%3Aworktree/">browse working tree</a>`));
  }
  return banners;
}

/** Sorted tree entries for the file table; null means bare repo with no ref. */
async function loadTreeRows(
  state: AppState, repo: Repo, ref: string, dirPath: string, sha: string | null,
  isWorktree: boolean, includeIgnored: boolean, statusEntries: Awaited<ReturnType<typeof getStatus>>,
  head: HeadState,
): Promise<FileRow[] | null> {
  if (repo.isBare) {
    if (!sha && !ref) return null;
    const entries = sha || ref ? await listTree(repo, ref, dirPath) : [];
    return sortEntries(entries.map((e) => ({ ...e, path: e.path })));
  }
  if (isWorktree) {
    const wtEntries = await listWorktreeTree(repo, dirPath, includeIgnored);
    const rows = wtEntries.map((e) => {
      const st = statusForPath(statusEntries, e.path);
      // nested repo detection
      const child = [...state.byWorktree.values()].find((r) => r.worktreePath === join(repo.worktreePath ?? '', e.path));
      return { name: e.name, path: e.path, type: e.type, mode: e.mode, oid: e.oid, size: e.size, target: e.target, state: e.state, deleted: e.deleted, diskState: e.deleted ? 'deleted' : (st ?? e.state), isNestedRepo: Boolean(child), childRepoId: child?.id };
    });
    return sortEntries(rows);
  }
  const entries = await listTree(repo, ref, dirPath);
  // Badges share the page's precomputed head/status; resolve them
  // concurrently (Promise.all preserves entry order).
  const rows = await Promise.all(entries.map(async (e): Promise<FileRow> => {
    const badge = await diskBadgeFor(repo, sha, e.path, e.type === 'file' ? e.oid : null, e.type === 'dir', statusEntries, head);
    return { ...e, diskState: badge ?? undefined };
  }));
  return sortEntries(rows);
}

/** Symlink target text for committed symlink rows. */
async function annotateSymlinkTargets(repo: Repo, rows: FileRow[], isWorktree: boolean): Promise<void> {
  for (const r of rows) {
    if (r.type === 'symlink' && !r.target && !isWorktree) {
      const bytes = await readBlobByOid(repo, r.oid);
      if (bytes) r.target = decodeText(bytes).text;
    }
  }
}

/** Worktree mtimes for the showMtime file table. */
async function annotateWorktreeMtimes(repo: Repo, rows: FileRow[], isWorktree: boolean): Promise<void> {
  if (isWorktree) {
    // mtime shown instead of last commit (filetable showMtime mode) - set mtime from lstat
    for (const r of rows) {
      if (repo.worktreePath) {
        try { r.mtime = (await lstat(join(repo.worktreePath, r.path))).mtimeMs; } catch { /* deleted */ }
      }
    }
  }
}

/** Ref selector / clone toolbar for the tree page. */
async function treeRefBar(
  repo: Repo, ref: string, isWorktree: boolean, rd: RefData, includeIgnored: boolean,
): Promise<ReturnType<typeof html>> {
  const base = `/${escapeRepoId(repo.id)}`;
  const branches = rd.branches;
  const tags = rd.tags;
  const remotes = rd.remotes;
  const jj = isJjRepo(repo);
  const refNames = jj
    ? []
    : [...branches.map((b) => b.short), ...tags.map((t) => t.short), ...((await listRefs(repo, 'refs/remotes')).map((r) => r.short))];
  const extraRefs = repo.isBare ? [] : [{ label: 'Working tree', value: ':worktree' }];
  const currentLabel = isWorktree ? ':worktree' : ref;
  const selector = jj
    ? refSelectorFor(repo, rd, currentLabel, 'tree')
    : refSelector(repo.id, currentLabel, refNames, extraRefs, 'tree');
  const countsLine = jj
    ? html`<span class="muted small"><a href="${base}/-/bookmarks">${rd.counts.bookmarks ?? 0} bookmarks</a> · <a href="${base}/-/tags">${tags.length} tags</a></span>`
    : html`<span class="muted small"><a href="${base}/-/branches">${branches.length} branches</a> · <a href="${base}/-/tags">${tags.length} tags</a></span>`;
  return html`<div class="refbar">
<span class="toolgroup">${selector}
${countsLine}</span>
<span class="toolsep" aria-hidden="true"></span>
<span class="toolgroup"><button type="button" class="btn" data-finder-open data-repo="${escapeRepoId(repo.id)}" data-ref="${ref}">Go to file (t)</button>
<details class="codedropdown"><summary class="btn">Code ▾</summary>
<div class="menu">
${repo.worktreePath ? html`<div>Local path <code>${shortenHome(repo.worktreePath)}</code> ${copyButton(repo.worktreePath)}</div>` : ''}
<div>Clone <code>git clone ${repo.worktreePath ?? repo.gitDir}</code> ${copyButton(`git clone ${repo.worktreePath ?? repo.gitDir}`)}</div>
${remotes.map((r) => html`<div>${r.name} <code>${r.redactedFetch}</code> ${copyButton(r.redactedFetch)}</div>`)}
<div><a href="${base}/-/archive/${encodeRef(ref)}.tar.gz">Download .tar.gz</a> · <a href="${base}/-/archive/${encodeRef(ref)}.zip">Download .zip</a></div>
</div>
</details></span>
<span class="toolsep" aria-hidden="true"></span>
<span class="toolgroup"><button type="button" class="btn" data-pane-toggle="tree-layout:no-source" aria-expanded="true">Files</button>
<button type="button" class="btn" data-pane-toggle="tree-layout:no-inspector" aria-expanded="true">Inspector</button></span>
<span class="spanauto">${isWorktree ? html`<a class="btn" href="?ignored=${includeIgnored ? '0' : '1'}">${includeIgnored ? 'Hide ignored' : 'Show ignored'}</a>` : ''}</span>
</div>`;
}

/** PathBar items for the tree page. */
async function treePathItems(
  repo: Repo, dirPath: string, sha: string | null, statusEntries: Awaited<ReturnType<typeof getStatus>>,
  head: HeadState,
): Promise<ReturnType<typeof repoPathItems>> {
  const basePath = repo.isBare ? repo.gitDir : join(repo.worktreePath ?? '', dirPath);
  const diskBadge = !repo.isBare && sha
    ? await diskBadgeFor(repo, sha, dirPath || '', null, true, statusEntries, head)
    : null;
  return repoPathItems(repo, {
    head: repo.isBare
      ? []
      : [{ label: 'Path', path: basePath }, ...(diskBadge ? [{ label: 'Disk state', text: diskBadge, badge: diskBadge }] : [])],
    includeWorktree: false,
    includeCommonDir: true,
    gitDirText: `Not checked out (bare repository) — ${shortenHome(repo.gitDir)}`,
  });
}

/** Repo home / tree page (ref may be :worktree). */
export async function treePage(
  state: AppState, repo: Repo, ref: string, dirPath: string, params: URLSearchParams,
): Promise<string> {
  const isWorktree = ref === ':worktree';
  const base = `/${escapeRepoId(repo.id)}`;
  if (!isWorktree) ref = await resolveJjRef(repo, ref);
  const head = await headInfo(repo);
  const rd = await refData(state, repo, isWorktree ? (head.branch ?? null) : ref);
  const def = rd.def;
  const sha = await resolveTreeSha(repo, ref, isWorktree, head);
  const statusEntries = (!repo.isBare && repo.worktreePath) ? await getStatus(repo) : [];
  const banners = await treeBanners(repo, base, isWorktree, head, rd.flags, statusEntries.length);
  const includeIgnored = params.get('ignored') === '1';
  const loadedRows = await loadTreeRows(state, repo, ref, dirPath, sha, isWorktree, includeIgnored, statusEntries, head);
  if (loadedRows === null) return repoLayout(state, repo, repo.id, 'code', html`<div class="box muted">Bare repository — no ref selected.</div>`);
  const rows = loadedRows;
  await annotateSymlinkTargets(repo, rows, isWorktree);
  const fragUrl = !isWorktree
    ? `/_/frag/lastcommits?repo=${encodeURIComponent(repo.id)}&ref=${encodeURIComponent(ref)}&path=${encodeURIComponent(dirPath)}`
    : undefined;
  await annotateWorktreeMtimes(repo, rows, isWorktree);
  const table = fileTable(repo, ref, dirPath, rows, { fragUrl: isWorktree ? undefined : fragUrl, showMtime: isWorktree });
  const crumbs = breadcrumbs(repo.id, 'tree', ref, dirPath);
  const latest = (!isWorktree && !head.unborn) ? await latestCommitBar(state, repo, ref, dirPath, sha) : html``;
  const sidebar = treeSidebar(repo, ref, dirPath);
  const isRoot = !dirPath;
  const readme = (!repo.isBare && (isRoot || dirPath)) ? await readmePanel(repo, isWorktree ? (head.branch ?? def ?? 'HEAD') : ref, dirPath, isWorktree, rows) : html``;
  // Consistent inspector on every tree page: full at the root, compact in subdirectories.
  const aboutSidebar = await aboutSidebarHtml(state, repo, ref, sha, isRoot, head, statusEntries);
  const refBar = await treeRefBar(repo, ref, isWorktree, rd, includeIgnored);
  const pathItems = await treePathItems(repo, dirPath, sha, statusEntries, head);
  const nestedNote: ReturnType<typeof html> = isWorktree && rows.some((r) => r.isNestedRepo) ? banner('info', html`Entries marked <span class="badge kind">repo</span> are nested repositories — open them as their own repo.`) : html``;
  const bodyInner = html`
<div class="pagehead">${crumbs}</div>
${banners}
${nestedNote}
${latest}
${refBar}
<div class="treelayout ${isRoot ? 'with-inspector' : ''}" id="tree-layout" data-panes>
${sidebar}
<div class="treemain">
${table}
${readme}
${isRoot ? '' : aboutSidebar}
</div>
${isRoot ? aboutSidebar : ''}
</div>`;
  return repoLayout(state, repo, `${repo.id}`, 'code', bodyInner, { pathItems });
}

/** True for RepoMetadata-shaped cache values. */
function isRepoMetadata(value: unknown): value is RepoMetadata {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const o = value as Record<string, unknown>;
  const topics = o['topics'];
  return typeof o['description'] === 'string' && typeof o['homepage'] === 'string'
    && Array.isArray(topics) && topics.every((t) => typeof t === 'string')
    && (o['license'] === null || typeof o['license'] === 'string');
}

/** About-section metadata cached by the commit sha it was read at. */
async function cachedRepoMetadata(state: AppState, repo: Repo, ref: string, sha: string | null): Promise<RepoMetadata> {
  if (!sha) return repoMetadata(repo, ref);
  const key = `repometa:${repo.id}:${sha}`;
  const hit = state.cache.getValidated(key, isRepoMetadata);
  if (hit) return hit;
  const meta = await repoMetadata(repo, ref);
  state.cache.set(key, meta, approxBytes(meta));
  return meta;
}

/** Tracked-file bytes at a sha (recursive ls-tree sum), cached by sha. */
async function cachedTrackedBytes(state: AppState, repo: Repo, sha: string): Promise<number> {
  const key = `trackedbytes:${repo.id}:${sha}`;
  const hit = state.cache.getValidated(key, isFiniteNumber);
  if (hit !== undefined) return hit;
  const all = await listAllFiles(repo, sha);
  const n = all.reduce((a, f) => a + Math.max(0, f.size), 0);
  state.cache.set(key, n, 16);
  return n;
}

/** Repository inspector pane. Full at the tree root; compact (no size/contributor/language scans) in subdirectories. */
async function aboutSidebarHtml(
  state: AppState, repo: Repo, ref: string, sha: string | null, full: boolean,
  head: HeadState, statusEntries: Awaited<ReturnType<typeof getStatus>>,
): Promise<ReturnType<typeof html>> {
  const base = `/${escapeRepoId(repo.id)}`;
  const rd = await refData(state, repo, head.branch ?? ref);
  const flags = rd.flags;
  const effRef = head.branch ?? ref;
  // Metadata is read at effRef; cache it under that ref's commit sha. A
  // branch name that is also a tag resolves to the tag in git, so skip the
  // cache then (head.sha would key the tag's content by the branch tip).
  let metaSha: string | null = sha;
  if (head.branch) metaSha = rd.tags.some((t) => t.short === head.branch) ? null : head.sha;
  const tl = effRef ? await cachedRepoMetadata(state, repo, effRef, metaSha) : { description: '', topics: [], license: null, homepage: '' };
  const desc = tl.description;
  const remotes = rd.remotes;
  const staged = statusEntries.filter((s) => s.x !== '.' && s.x !== '?' && s.x !== '!').length;
  const modified = statusEntries.filter((s) => s.y !== '.' && s.kind === 'tracked').length;
  const untracked = statusEntries.filter((s) => s.kind === 'untracked').length;
  const conflicted = statusEntries.filter((s) => s.kind === 'conflicted').length;
  const co = await countObjects(repo);
  const trackedBytes = full && sha ? await cachedTrackedBytes(state, repo, sha) : 0;
  const contrib = full && sha ? await contributors(repo, sha).catch(() => []) : [];
  const langs = full && effRef && sha ? await computeLanguages(repo, sha).catch(() => ({ bar: [], below: [], totalBytes: 0, belowBytes: 0 })) : { bar: [], below: [], totalBytes: 0, belowBytes: 0 };
  const upstream = head.branch ? rd.branches.find((b) => b.short === head.branch)?.upstream : undefined;
  let abText = '';
  if (head.branch && upstream) {
    const ab = await aheadBehind(repo, upstream, head.branch);
    abText = `↑${ab.behind} ↓${ab.ahead}`;
  }
  const related = repo.parentId || repo.children.length > 0 ? html`<section class="aboutsec"><h3>Related repositories</h3>
${repo.parentId ? html`<div>Parent: <a href="/${escapeRepoId(repo.parentId)}">${repo.parentId}</a> (${state.byId.get(repo.parentId)?.relation ?? ''})</div>` : ''}
${repo.children.map((cid) => { const c = state.byId.get(cid); return c ? html`<div>${c.relation ?? 'nested'}: <a href="/${escapeRepoId(c.id)}">${c.id}</a></div>` : ''; })}
</section>` : '';
  const flagsList: string[] = [];
  if (flags.shallow) flagsList.push('shallow');
  if (flags.partial) flagsList.push('partial');
  if (flags.lfs) flagsList.push('LFS');
  if (flags.sparse) flagsList.push('sparse checkout');
  if (flags.hasHooks) flagsList.push('has hooks');
  return html`<aside class="aboutside" aria-label="Repository inspector">
<section class="aboutsec"><h3>About</h3>
${desc ? html`<p>${desc}</p>` : ''}
${tl.homepage ? (safeUrl(tl.homepage) !== '#' ? html`<p><a href="${safeUrl(tl.homepage)}">${tl.homepage}</a></p>` : html`<p>${tl.homepage}</p>`) : ''}
${tl.topics.length ? html`<div class="topics">${tl.topics.map((t) => html`<span class="chip">${t}</span>`)}</div>` : ''}
${tl.license ? html`<div>License: ${tl.license}</div>` : ''}
<div class="small"><a href="#documents">README</a> · <a href="${base}/-/insights">Activity</a></div>
</section>
<section class="aboutsec"><h3>Remotes</h3>
${remotes.length ? remotes.map((r) => html`<div>${remoteBadges([r])} <code class="small">${r.redactedFetch}</code><div class="muted small">Last fetch: ${r.lastFetch ? relTime(Math.floor(r.lastFetch / 1000)) : 'never fetched'}</div></div>`) : html`<div class="muted">local only</div>`}
${upstream ? html`<div class="small">Upstream <code>${upstream}</code> ${abText}</div>` : ''}
</section>
<section class="aboutsec"><h3>HEAD</h3>
<div>${head.branch ? html`Branch <code>${head.branch}</code>` : head.detached ? html`Detached at <code>${head.sha ? shortSha(head.sha) : ''}</code>` : 'Unborn'}</div>
${flags.operation ? html`<div class="warntext">${flags.operation}</div>` : ''}
</section>
${repo.isBare ? '' : html`<section class="aboutsec"><h3>Working tree</h3><div class="small">Staged ${staged} · Modified ${modified} · Untracked ${untracked} · Conflicted ${conflicted}</div><a href="${base}/-/status">Status</a> · <a href="${base}/-/tree/%3Aworktree/">Browse working tree</a></section>`}
<section class="aboutsec"><h3>Size</h3>
<div class="small">.git objects: ${co['size'] ?? '—'} + pack ${co['size-pack'] ?? '—'}${full ? html` · Tracked: ${fmtBytes(trackedBytes)}` : ''}</div>
${full ? '' : html`<div class="small"><a href="${base}/-/about">Full size and internals</a></div>`}
</section>
${flagsList.length ? html`<section class="aboutsec"><h3>Flags</h3><div>${flagsList.map((f) => html`<span class="badge">${f}</span>`)}</div></section>` : ''}
${full && contrib.length ? html`<section class="aboutsec"><h3>Contributors</h3><div class="avatars">${contrib.slice(0, 12).map((c) => avatar(c.email, c.name, 24))}${contrib.length > 12 ? html`<span class="muted">+${contrib.length - 12}</span>` : ''}</div><a href="${base}/-/insights/contributors">All contributors</a></section>` : ''}
${full && langs.bar.length ? html`<section class="aboutsec"><h3>Languages</h3>${languageBar(langs.bar)}</section>` : ''}
${related}
</aside>`;
}

/** Loaded blob bytes plus truncation/LFS/worktree-symlink state. */
interface BlobContent {
  bytes: Uint8Array;
  truncated: boolean;
  lfs: ReturnType<typeof parseLfsPointer>;
  lfsPresent: boolean;
  worktreeSymlinkTarget: string;
}

/** Blob metadata gathered after the bytes load: object, disk state, last commit. */
interface BlobMeta {
  blobOid: string | null;
  objLoc: string | null;
  diskBadge: string | null;
  wtState: string | null;
  last: Awaited<ReturnType<typeof lastCommitTouching>>;
  fileContribCount: number;
}

/** Inputs for `blobMainBody`. */
interface BlobMainBodyInput {
  state: AppState;
  repo: Repo;
  ref: string;
  relPath: string;
  params: URLSearchParams;
  content: BlobContent;
  binary: boolean;
  note: string;
  showPreview: boolean;
  previewHtml: ReturnType<typeof html>;
  codeHtml: ReturnType<typeof html>;
}

/** Inputs for `blobToolbar`. */
interface BlobToolbarInput {
  repo: Repo;
  ref: string;
  relPath: string;
  base: string;
  refNames: string[];
  hasPreview: boolean;
  showPreview: boolean;
  sha: string | null;
  isWorktree: boolean;
  remoteFileUrl: string | null;
  notPushed: boolean;
  text: string;
  refSelectorHtml: ReturnType<typeof html>;
}

/** Worktree blob load; returns the finished page string on early-exit paths. */
async function loadWorktreeBlob(
  state: AppState, repo: Repo, relPath: string, base: string, head: Awaited<ReturnType<typeof headInfo>>,
): Promise<BlobContent | string> {
  if (!repo.worktreePath) return repoLayout(state, repo, relPath, 'code', html`<div class="box muted">Bare repository.</div>`);
  const chk = await validateWorktreePath(repo, relPath);
  if (!chk.ok) {
    const msg = chk.status === 404 ? `“${relPath}” does not exist on disk (deleted tracked file or escaping symlink).` : chk.message;
    return repoLayout(state, repo, relPath, 'code', html`<div class="box"><h2>Working tree</h2><p>${msg}</p><p><a href="${base}/-/tree/%3Aworktree/${encodePath(relPath.split('/').slice(0, -1).join('/'))}">Back to directory</a> · <a href="${base}/-/blob/${encodeRef(head.branch ?? 'HEAD')}/${encodePath(relPath)}">View at HEAD</a></p></div>`);
  }
  const worktreeSymlinkTarget = chk.isSymlink ? (chk.linkTarget ?? '') : '';
  const read = await readWorktreeFile(chk.absPath, state.config.maxBlobBytes);
  if (!read) {
    const st = await lstat(chk.absPath);
    return repoLayout(state, repo, relPath, 'code', html`<div class="box muted">Not a regular file (type: ${st.isDirectory() ? 'directory' : 'special file'}). <a href="${base}/-/tree/%3Aworktree/${encodePath(relPath)}">Open as tree</a></div>`);
  }
  return { bytes: read.bytes, truncated: read.truncated, lfs: null, lfsPresent: false, worktreeSymlinkTarget };
}

/** Committed blob load (with LFS materialization); finished page string on early exits. */
async function loadCommittedBlob(
  state: AppState, repo: Repo, ref: string, relPath: string,
): Promise<BlobContent | string> {
  const oidPeek = await blobOidAt(repo, ref, relPath);
  if (!oidPeek) {
    return repoLayout(state, repo, relPath, 'code', html`<div class="box muted">File not found at this ref. It may be a missing object in a partial clone.</div>`);
  }
  let bytes = await readBlobByOid(repo, oidPeek);
  if (!bytes) {
    return repoLayout(state, repo, relPath, 'code', html`<div class="box"><h2>Object not available locally</h2><p class="muted">This blob (${shortSha(oidPeek)}) is missing — likely a partial clone (promisor). No fetch was attempted.</p>${pathBar([{ label: 'Worktree', path: repo.worktreePath ?? undefined }, { label: 'Object', text: oidPeek }])}</div>`);
  }
  // LFS handling
  const lfs = parseLfsPointer(bytes);
  let lfsPresent = false;
  if (lfs && lfs.oid) {
    const lp = lfsObjectPath(repo, lfs.oid);
    try {
      const lb = await Bun.file(lp).bytes();
      bytes = lb; lfsPresent = true;
    } catch { lfsPresent = false; }
  }
  let truncated = false;
  if (bytes.length > state.config.maxBlobBytes) {
    truncated = true;
    bytes = bytes.slice(0, state.config.maxBlobBytes);
  }
  return { bytes, truncated, lfs, lfsPresent, worktreeSymlinkTarget: '' };
}

/** Number of distinct contributors to a file at a sha, cached by sha + path. */
async function cachedFileContributors(
  state: AppState, repo: Repo, ref: string, relPath: string, sha: string,
): Promise<number> {
  const key = `filecontributors:${repo.id}:${sha}:${relPath}`;
  const hit = state.cache.getValidated(key, isFiniteNumber);
  if (hit !== undefined) return hit;
  const n = await countFileContributors(repo, ref, relPath);
  state.cache.set(key, n, 16);
  return n;
}

/** Object/disk/last-commit metadata for a blob. */
async function loadBlobMeta(
  state: AppState, repo: Repo, ref: string, relPath: string, sha: string | null, isWorktree: boolean, head: HeadState,
): Promise<BlobMeta> {
  const blobOid = isWorktree ? null : await blobOidAt(repo, ref, relPath);
  const objLoc = blobOid ? await objectLocation(repo, blobOid) : null;
  // One status fetch serves both the disk badge and the worktree state.
  const statusEntries = (!repo.isBare && repo.worktreePath) ? await getStatus(repo) : [];
  const diskBadge = !isWorktree && sha && !repo.isBare && repo.worktreePath
    ? await diskBadgeFor(repo, sha, relPath, blobOid, false, statusEntries, head)
    : null;
  const wtState = isWorktree ? (statusForPath(statusEntries, relPath) ?? 'clean') : null;
  const last = !isWorktree
    ? (sha ? await cachedLatestCommit(state, repo, ref, relPath, sha).catch(() => null) : await lastCommitTouching(repo, ref, relPath).catch(() => null))
    : null;
  const fileContribCount = !isWorktree && sha ? await cachedFileContributors(state, repo, ref, relPath, sha) : 0;
  return { blobOid, objLoc, diskBadge, wtState, last, fileContribCount };
}

/** Preview dispatch (markdown/image/pdf/csv/json/ipynb) for a blob. */
function blobPreview(
  base: string, ref: string, relPath: string, ext: string, text: string, binary: boolean, content: BlobContent,
): { previewHtml: ReturnType<typeof html>; hasPreview: boolean } {
  const { bytes, truncated, lfs, lfsPresent } = content;
  const isMd = MD_EXT.has(ext);
  const isImg = IMG_EXT.has(ext) || ext === 'svg';
  const isPdf = ext === 'pdf';
  const isCsv = CSV_EXT.has(ext);
  const isIpynb = ext === 'ipynb';
  let previewHtml: ReturnType<typeof html> = html``;
  let hasPreview = false;
  if (!binary && !truncated && (lfs === null || lfsPresent)) {
    if (isMd) {
      hasPreview = true;
      const md = renderMarkdown(text, (url, isImage) => {
        if (url.startsWith('/')) return url;
        const dir = relPath.includes('/') ? relPath.split('/').slice(0, -1).join('/') : '';
        const resolved = joinPath(dir, decodeURIComponent(url.split('#')[0]));
        if (isImage) return `${base}/-/raw/${encodeRef(ref)}/${encodePath(resolved)}`;
        // directory-like link -> tree, else blob
        return `${base}/-/blob/${encodeRef(ref)}/${encodePath(resolved)}`;
      });
      previewHtml = html`<div class="md preview">${raw(md)}</div>`;
    } else if (isImg) {
      hasPreview = true;
      previewHtml = html`<div class="imgpreview checker"><img alt="${relPath}" src="${base}/-/raw/${encodeRef(ref)}/${encodePath(relPath)}"><div class="muted small">${fmtBytes(bytes.length)}</div></div>`;
    } else if (isPdf) {
      hasPreview = true;
      previewHtml = html`<iframe class="pdfpreview" sandbox="allow-scripts" src="${base}/-/raw/${encodeRef(ref)}/${encodePath(relPath)}" title="PDF preview"></iframe>`;
    } else if (isCsv) {
      hasPreview = true;
      previewHtml = csvPreview(text, ext === 'tsv' ? '\t' : ',');
    } else if (ext === 'json') {
      hasPreview = true;
      try { previewHtml = html`<pre class="jsonpreview">${JSON.stringify(JSON.parse(text), null, 2)}</pre>`; } catch { hasPreview = false; }
    } else if (isIpynb) {
      hasPreview = true;
      previewHtml = ipynbPreview(text);
    }
  }
  return { previewHtml, hasPreview };
}

/** Remote view-on-remote link, or the not-pushed note, for a committed blob. */
async function blobRemoteLink(
  repo: Repo, relPath: string, sha: string | null, isWorktree: boolean, remotes: RefData['remotes'],
): Promise<{ remoteFileUrl: string | null; notPushed: boolean }> {
  let remoteFileUrl: string | null = null;
  let notPushed = false;
  if (!isWorktree && sha && remotes.length > 0) {
    const r0 = remotes.find((r) => r.webBase) ?? null;
    if (r0) {
      const { isContained } = await import('../../git/refs');
      const pushed = await isContained(repo, sha, `refs/remotes/${r0.name}`);
      if (pushed) remoteFileUrl = webUrls(r0.webType, r0.webBase, 'file', { sha, path: relPath });
      else notPushed = true;
    }
  }
  return { remoteFileUrl, notPushed };
}

/** PathBar items for a blob page. */
function blobPathItems(
  repo: Repo, relPath: string, base: string, isWorktree: boolean, meta: BlobMeta, content: BlobContent,
): ReturnType<typeof repoPathItems> {
  const { blobOid, objLoc, diskBadge, wtState } = meta;
  const { lfs, lfsPresent } = content;
  return repoPathItems(repo, {
    head: !repo.isBare && repo.worktreePath
      ? [{ label: 'File', path: join(repo.worktreePath, relPath), badge: diskBadge ?? wtState ?? undefined, badgeHref: diskBadge ? `${base}/-/blob/%3Aworktree/${encodePath(relPath)}` : undefined, text: isWorktree ? `on disk: ${wtState}` : undefined }]
      : [],
    includeWorktree: false,
    gitDirText: 'Not checked out (bare repository)',
    tail: [
      ...(blobOid ? [{ label: 'Object', text: blobOid }] : []),
      ...(objLoc ? [{ label: 'Location', text: objLoc }] : []),
      ...(lfs ? [{ label: 'LFS', text: lfsPresent ? `present (${lfs.oid.slice(0, 12)}…)` : 'not present locally' }] : []),
    ],
  });
}

/** Worktree panelead + optional diff-vs-HEAD appended to a blob body. */
async function appendWorktreeDiff(
  state: AppState, repo: Repo, ref: string, relPath: string, params: URLSearchParams, mainBody: ReturnType<typeof html>,
): Promise<ReturnType<typeof html>> {
  const base = `/${escapeRepoId(repo.id)}`;
  let out = html`${mainBody}<div class="panelead"><a href="${base}/-/status">Changes vs HEAD</a> · <a href="${base}/-/blob/%3Aworktree/${encodePath(relPath)}?diff=1">Show diff vs HEAD</a></div>`;
  if (params.get('diff') === '1') {
    const { diffWorktree } = await import('../../git/diff');
    const all = await diffWorktree(repo, false, { maxDiffBytes: state.config.maxDiffBytes });
    const mine = all.filter((f) => f.newPath === relPath || f.oldPath === relPath);
    if (mine.length) {
      const { diffView } = await import('../components/diffview');
      out = html`${out}${diffView(repo, mine, { ctxTag: 'wt', viewNewRef: ref, langForFile: (fpath) => hljsLangForFile(fpath) })}`;
    } else out = html`${out}<div class="muted">No changes vs HEAD (new/untracked file or clean).</div>`;
  }
  return out;
}

/** Main blob pane: binary / too-large / LFS-pointer panels, else preview or code. */
async function blobMainBody(input: BlobMainBodyInput): Promise<ReturnType<typeof html>> {
  const { state, repo, ref, relPath, params, content, binary, note, showPreview, previewHtml, codeHtml } = input;
  const base = `/${escapeRepoId(repo.id)}`;
  const { bytes, truncated, lfs, lfsPresent } = content;
  if (binary) {
    return html`<div class="box"><p>Binary file · ${fmtBytes(bytes.length)}</p><p><a class="btn" href="${base}/-/raw/${encodeRef(ref)}/${encodePath(relPath)}?download=1">Download</a> <a class="btn" href="${base}/-/raw/${encodeRef(ref)}/${encodePath(relPath)}">Raw</a></p></div>`;
  }
  if (truncated && bytes.length === 0) {
    return html`<div class="box muted">File too large to display.</div>`;
  }
  if (lfs && !lfsPresent) {
    return html`<div class="box"><h3>LFS pointer</h3><pre>${lfs.raw.slice(0, LFS_POINTER_PREVIEW_CHARS)}</pre><p class="muted">LFS object not present locally (${lfs.oid ? shortSha(lfs.oid) : 'unknown oid'}).</p></div>`;
  }
  let mainBody = showPreview ? previewHtml : codeHtml;
  if (truncated) mainBody = html`${mainBody}<div class="box muted">File too large to display fully (${fmtBytes(bytes.length)} shown). <a href="${base}/-/raw/${encodeRef(ref)}/${encodePath(relPath)}?download=1">Download raw</a></div>`;
  if (note) mainBody = html`${mainBody}<div class="muted small">${note}</div>`;
  if (ref === ':worktree') mainBody = await appendWorktreeDiff(state, repo, ref, relPath, params, mainBody);
  return mainBody;
}

/** Blob toolbar (view toggle, ref selector, blame/raw/download actions). */
function blobToolbar(input: BlobToolbarInput): ReturnType<typeof html> {
  const { ref, relPath, base, hasPreview, showPreview, sha, isWorktree, remoteFileUrl, notPushed, text, refSelectorHtml } = input;
  const segLinks = (v: string): string => `${base}/-/blob/${encodeRef(ref)}/${encodePath(relPath)}?view=${v}`;
  const seg = (label: string, v: string, active: boolean): ReturnType<typeof html> => html`<a class="seg ${active ? 'active' : ''}" href="${segLinks(v)}">${label}</a>`;
  return html`<div class="blobbar">
${hasPreview ? html`<span class="segmented" role="group" aria-label="View">${seg('Preview', 'preview', showPreview)}${seg('Code', 'code', !showPreview)}</span>` : ''}
<span class="toolgroup">${refSelectorHtml}</span>
<span class="toolsep" aria-hidden="true"></span>
<span class="toolgroup"><a class="btn" href="${base}/-/blame/${encodeRef(ref)}/${encodePath(relPath)}">Blame</a>
<button type="button" class="btn" data-pane-toggle="tree-layout:no-source" aria-expanded="true">Files</button></span>
<span class="toolsep" aria-hidden="true"></span>
<span class="toolgroup"><a class="btn" href="${base}/-/raw/${encodeRef(ref)}/${encodePath(relPath)}">Raw</a>
${copyButton(text, 'Copy contents')}
<a class="btn" href="${base}/-/raw/${encodeRef(ref)}/${encodePath(relPath)}?download=1">Download</a>
${sha && !isWorktree ? html`<a class="btn" href="${base}/-/blob/${sha}/${encodePath(relPath)}">Permalink</a>` : ''}
${remoteFileUrl ? html`<a class="btn" href="${safeUrl(remoteFileUrl)}">View on remote</a>` : notPushed ? html`<span class="muted small" title="This commit is not on any remote-tracking branch">not pushed to remote</span>` : ''}</span>
<span class="spanauto"><label class="muted small"><input type="checkbox" data-wrap-toggle> Soft wrap</label></span>
</div>`;
}

/** Blob page. */
export async function blobPage(
  state: AppState, repo: Repo, ref: string, relPath: string, params: URLSearchParams,
): Promise<string> {
  const isWorktree = ref === ':worktree';
  const base = `/${escapeRepoId(repo.id)}`;
  if (!isWorktree) ref = await resolveJjRef(repo, ref);
  const head = await headInfo(repo);
  const rd = await refData(state, repo);
  const refNames = [...rd.branches.map((b) => b.short), ...rd.tags.map((t) => t.short)];
  const blobRefSelector = isJjRepo(repo)
    ? refSelectorFor(repo, rd, ref, 'blob')
    : refSelector(repo.id, ref, refNames, repo.isBare ? [] : [{ label: 'Working tree', value: ':worktree' }], 'blob');
  const sha = isWorktree ? head.sha : await verifyCommit(repo, ref);
  const ext = extOf(relPath);
  const loaded = isWorktree
    ? await loadWorktreeBlob(state, repo, relPath, base, head)
    : await loadCommittedBlob(state, repo, ref, relPath);
  if (typeof loaded === 'string') return loaded;
  const content = loaded;
  const { bytes, worktreeSymlinkTarget } = content;
  const binary = isBinary(bytes);
  const decoded = binary ? { text: '', note: '' } : decodeText(bytes);
  const text = decoded.text;
  const lineCount = text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0;
  const meta = await loadBlobMeta(state, repo, ref, relPath, sha, isWorktree, head);
  const hljs = hljsLang(langForFile(relPath, text));
  const viewParam = params.get('view') ?? (MD_EXT.has(ext) ? 'preview' : 'code');
  const { previewHtml, hasPreview } = blobPreview(base, ref, relPath, ext, text, binary, content);
  const showPreview = viewParam === 'preview' && hasPreview;
  const codeHtml = (!binary && bytes.length > 0) ? codeView(text, hljs) : html``;
  const { remoteFileUrl, notPushed } = await blobRemoteLink(repo, relPath, sha, isWorktree, rd.remotes);
  const pathItems = blobPathItems(repo, relPath, base, isWorktree, meta, content);
  const headRef = head.branch ?? 'HEAD';
  const historyHref = isWorktree ? `${base}/-/commits/${encodeRef(headRef)}/${encodePath(relPath)}` : `${base}/-/commits/${encodeRef(ref)}/${encodePath(relPath)}`;
  const mainBody = await blobMainBody({ state, repo, ref, relPath, params, content, binary, note: decoded.note, showPreview, previewHtml, codeHtml });
  const body = html`
<div class="pagehead">${breadcrumbs(repo.id, 'blob', ref, relPath)} ${kindBadges(repo)}</div>
${meta.last ? html`<div class="latestcommit panelead">${avatar(meta.last.authorEmail, meta.last.authorName, 24)} <a href="${base}/-/commit/${meta.last.sha}">${meta.last.subject}</a> <span class="muted small">${meta.last.authorName} · ${relTime(meta.last.committerDate)} · ${meta.fileContribCount} contributors</span></div>` : ''}
${blobToolbar({ repo, ref, relPath, base, refNames, hasPreview, showPreview, sha, isWorktree, remoteFileUrl, notPushed, text, refSelectorHtml: blobRefSelector })}
<div class="treelayout" id="tree-layout" data-panes>
${treeSidebar(repo, ref, relPath)}
<div class="treemain">${mainBody}</div>
</div>
<div class="panebottom"><span class="muted small">${lineCount} lines (${fmtBytes(bytes.length)})${worktreeSymlinkTarget ? html` · symlink → ${worktreeSymlinkTarget}` : ''}</span><a class="btn small" href="${historyHref}">History</a></div>`;
  return repoLayout(state, repo, relPath, 'code', body, { pathItems });
}

function joinPath(dir: string, rel: string): string {
  const parts = (dir ? dir.split('/') : []).concat(rel.split('/'));
  const out: string[] = [];
  for (const p of parts) {
    if (p === '.' || p === '') continue;
    if (p === '..') out.pop(); else out.push(p);
  }
  return out.join('/');
}

function csvPreview(text: string, delim: string): ReturnType<typeof html> {
  const lines = text.split('\n').filter((l) => l.trim() !== '');
  const total = lines.length;
  const shown = lines.slice(0, CSV_PREVIEW_MAX_ROWS);
  const rows = shown.map((line) => {
    const cells = splitCsvLine(line, delim);
    return html`<tr>${cells.map((c) => html`<td>${c}</td>`)}</tr>`;
  });
  return html`<div class="box csvwrap"><table class="csvtable"><tbody>${rows}</tbody></table><div class="muted small">Showing ${shown.length} of ${total} rows</div></div>`;
}

function splitCsvLine(line: string, delim: string): string[] {
  if (delim === '\t') return line.split('\t');
  const out: string[] = []; let cur = ''; let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQ) {
      if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else inQ = false; }
      else cur += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === delim) { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

function isNotebookRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function notebookSourceText(source: unknown): string {
  if (typeof source === 'string') return source;
  if (Array.isArray(source)) {
    return source.map((part) => (typeof part === 'string' ? part : '')).join('');
  }
  return '';
}

function ipynbPreview(text: string): ReturnType<typeof html> {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isNotebookRecord(parsed)) return html`<div class="box muted">Invalid notebook JSON.</div>`;
    const cellsValue: unknown = parsed['cells'];
    const cells = Array.isArray(cellsValue) ? cellsValue : [];
    const parts: Array<ReturnType<typeof html>> = [];
    for (const cellValue of cells) {
      if (!isNotebookRecord(cellValue)) continue;
      const src = notebookSourceText(cellValue['source']);
      const cellType = cellValue['cell_type'];
      if (cellType === 'markdown') {
        parts.push(html`<div class="md">${raw(renderMarkdown(src))}</div>`);
      } else if (cellType === 'code') {
        parts.push(html`<pre class="ipynbcode">${src}</pre>`);
        const outputsValue: unknown = cellValue['outputs'];
        const outputs = Array.isArray(outputsValue) ? outputsValue : [];
        for (const outputValue of outputs) {
          if (!isNotebookRecord(outputValue)) continue;
          const outText = outputValue['text'];
          const outData = outputValue['data'];
          if (typeof outText === 'string') {
            parts.push(html`<pre class="ipynbout">${outText}</pre>`);
          } else if (isNotebookRecord(outData) && typeof outData['image/png'] === 'string') {
            parts.push(html`<img alt="output" src="data:image/png;base64,${outData['image/png']}">`);
          } else if (isNotebookRecord(outData) && typeof outData['text/plain'] === 'string') {
            parts.push(html`<pre class="ipynbout">${outData['text/plain']}</pre>`);
          }
        }
      }
    }
    return html`<div class="box ipynb">${parts}</div>`;
  } catch {
    return html`<div class="box muted">Invalid notebook JSON.</div>`;
  }
}

async function countFileContributors(repo: Repo, ref: string, path: string): Promise<number> {
  const r = await runGit(targetOf(repo), ['shortlog', '-sn', ref, '--', path]);
  if (!r.ok) return 0;
  return r.text.split('\n').filter((l) => l.trim()).length;
}

/** Blame page. */
export async function blamePage(
  state: AppState, repo: Repo, ref: string, relPath: string, params: URLSearchParams,
): Promise<string> {
  const isWorktree = ref === ':worktree';
  const base = `/${escapeRepoId(repo.id)}`;
  if (!isWorktree) ref = await resolveJjRef(repo, ref);
  const ignore = params.get('ignore') !== '0';
  let lines: Awaited<ReturnType<typeof blame>>;
  if (isWorktree) {
    lines = await blame(repo, null, relPath, ignore);
  } else {
    lines = await blame(repo, ref, relPath, ignore);
  }
  if (lines.length > BLAME_MAX_LINES) {
    return repoLayout(state, repo, relPath, 'code', html`<div class="box muted">Blame refused for very large files (${lines.length} lines). <a href="${base}/-/blob/${encodeRef(ref)}/${encodePath(relPath)}">View Code</a></div>`);
  }
  const oid = isWorktree ? null : await blobOidAt(repo, ref, relPath);
  const objLoc = oid ? await objectLocation(repo, oid) : null;
  const rd = await refData(state, repo);
  const pathItems = repoPathItems(repo, {
    head: repo.worktreePath && !repo.isBare ? [{ label: 'File', path: join(repo.worktreePath, relPath) }] : [],
    includeWorktree: false,
    gitDirText: 'Not checked out (bare repository)',
    tail: [
      ...(oid ? [{ label: 'Object', text: oid }] : []),
      ...(objLoc ? [{ label: 'Location', text: objLoc }] : []),
    ],
  });
  const branches = rd.branches; const tags = rd.tags;
  const body = html`
<div class="pagehead">${breadcrumbs(repo.id, 'blame', ref, relPath)}</div>
<div class="blobbar">
<span class="toolgroup"><a class="btn" href="${base}/-/blob/${encodeRef(ref)}/${encodePath(relPath)}">Code</a>
${isJjRepo(repo) ? refSelectorFor(repo, rd, ref, 'blame') : refSelector(repo.id, ref, [...branches.map((b) => b.short), ...tags.map((t) => t.short)], repo.isBare ? [] : [{ label: 'Working tree', value: ':worktree' }], 'blame')}</span>
<span class="toolsep" aria-hidden="true"></span>
<span class="toolgroup"><a class="btn" href="${base}/-/blame/${encodeRef(ref)}/${encodePath(relPath)}?ignore=${ignore ? '0' : '1'}">${ignore ? 'Show ignored revisions' : 'Apply .git-blame-ignore-revs'}</a>
<span class="muted small">${lines.length} lines</span></span>
</div>
${blameView(repo, lines, ref, hljsLangForFile(relPath, lines.map((l) => l.content).join('\n')))}`;
  return repoLayout(state, repo, `Blame ${relPath}`, 'code', body, { pathItems });
}
