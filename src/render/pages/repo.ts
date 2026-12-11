/** Repo home, tree, blob, raw helpers, blame pages. */
import type { AppState, Repo } from '../../context';
import { html, raw, escapeHtml } from '../html';
import { repoLayout, operationBanner, diskBadgeFor } from './common';
import { pathBar, copyButton, refSelector, breadcrumbs, banner, avatar, languageBar, frag, kindBadges, remoteBadges, encodeRef } from '../components/common';
import { fileTable, sortEntries } from '../components/filetable';
import { codeView } from '../components/codeview';
import { blameView } from '../components/blameview';
import { listTree, listWorktreeTree, type TreeEntry } from '../../git/tree';
import { listBranches, listTags, defaultBranch, headInfo, verifyCommit, aheadBehind, listRefs } from '../../git/refs';
import { getCommit, listCommits, countCommits, lastCommitTouching } from '../../git/log';
import { readBlobAt, readBlobByOid, blobOidAt, isBinary, parseLfsPointer, lfsObjectPath, decodeText, objectLocation, rawContentType, diskState } from '../../git/blob';
import { repoDescription, repoTopicsLicense, repoFlags, findReadme, countObjects, listHooks } from '../../git/meta';
import { contributors, computeLanguages } from '../../git/stats';
import { getRemotes, webUrls, configGet } from '../../git/remotes';
import { getStatus, statusForPath } from '../../git/status';
import { blame } from '../../git/blame';
import { renderMarkdown } from '../markdown';
import { relTime, fmtBytes, fmtDate, shortSha, timeEl } from '../time';
import { escapeRepoId, shortenHome } from '../../git/repo';
import { validateWorktreePath, readWorktreeFile } from '../../fs/worktree';
import { lstat, readlink } from 'node:fs/promises';
import { join } from 'node:path';
import { languageForPath, languageFromShebang } from '../../git/stats';
import { runGit } from '../../git/exec';
import { targetOf } from '../../git/repo';
import { listStashes, worktreeList } from '../../git/local';
import { fileTableSortNote } from './repoHelpers';

/** Encodes path segments. */
export function encPath(p: string): string { return p.split('/').map(encodeURIComponent).join('/'); }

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

/** Previewable extensions. */
const MD_EXT = new Set(['md', 'markdown', 'mdx']);
const IMG_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico', 'bmp']);
const CSV_EXT = new Set(['csv', 'tsv']);

function extOf(p: string): string { return p.split('.').pop()?.toLowerCase() ?? ''; }

/** File-tree sidebar placeholder + filter (fragment-loaded). */
function treeSidebar(state: AppState, repo: Repo, ref: string, currentPath: string): ReturnType<typeof html> {
  void state;
  const fragUrl = `/_/frag/tree?repo=${encodeURIComponent(repo.id)}&ref=${encodeURIComponent(ref)}&path=${encodeURIComponent(currentPath)}`;
  return html`<aside class="treesidebar">
<div class="treesidehead"><strong>Files</strong> <button type="button" class="btn small" data-pane-toggle="tree-layout:no-source" aria-expanded="true">Hide</button></div>
<input type="search" placeholder="Filter files…" data-tree-filter aria-label="Filter files">
<div class="treefragwrap">${frag(fragUrl, 'Load file tree')}</div>
</aside>`;
}

/** Latest commit bar. */
async function latestCommitBar(repo: Repo, ref: string, path: string): Promise<ReturnType<typeof html>> {
  const base = `/${escapeRepoId(repo.id)}`;
  const c = path ? await lastCommitTouching(repo, ref, path) : await getCommit(repo, ref);
  if (!c) return html``;
  const total = await countCommits(repo, ref);
  return html`<div class="latestcommit panelead">
${avatar(c.authorEmail, c.authorName, 24)}
<div class="lcmeta">
<a href="${base}/-/commit/${c.sha}">${c.subject}</a>
<span class="muted small">${c.authorName} · <time datetime="${new Date(c.committerDate * 1000).toISOString()}">${relTime(c.committerDate)}</time></span>
</div>
<span class="muted small">${total.toLocaleString()} commits</span>
<a class="btn small" href="${base}/-/commits/${encodeRef(ref)}/${path ? encPath(path) : ''}">History</a>
<code>${shortSha(c.sha)}</code> ${copyButton(c.sha, '')}
</div>`;
}

/** README panel tabs. */
async function readmePanel(repo: Repo, ref: string, dirPath: string, isWorktree: boolean, bytesOverride?: Uint8Array | null): Promise<ReturnType<typeof html>> {
  const base = `/${escapeRepoId(repo.id)}`;
  const names = ['README', 'LICENSE', 'LICENCE', 'COPYING', 'CONTRIBUTING', 'CODE_OF_CONDUCT', 'SECURITY', 'CHANGELOG'];
  // Find present files at this dir (committed tree or worktree listing handled by caller entries).
  let present: string[] = [];
  let getBytes: (p: string) => Promise<Uint8Array | null> = async (p) => readBlobAt(repo, ref, p);
  if (isWorktree) {
    const entries = await listWorktreeTree(repo, dirPath, false);
    present = entries.filter((e) => e.type === 'file').map((e) => e.name);
    getBytes = async (p) => {
      if (!repo.worktreePath) return null;
      try { const b = await readWorktreeFile(join(repo.worktreePath, p), 2 * 1024 * 1024); return b ? b.bytes : null; } catch { return null; }
    };
  } else {
    const entries = await listTree(repo, ref, dirPath);
    present = entries.filter((e) => e.type === 'file').map((e) => e.name);
  }
  void bytesOverride;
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
        if (isImage) return `${base}/-/raw/${encodeRef(ref)}/${encPath(join(dirPath, url))}`;
        return `${base}/-/tree/${encodeRef(ref)}/${encPath(join(dirPath, url))}`;
      });
      const headings = [...text.matchAll(/^#{1,6}\s+(.+)$/gm)].map((m) => m[1].trim());
      content = html`<div class="md">${raw(md)}</div>${headings.length ? html`<details class="outline"><summary>Outline</summary><ul>${headings.map((h) => html`<li>${h}</li>`)}</ul></details>` : ''}`;
    } else {
      content = html`<pre class="readmeplain">${text.slice(0, 50000)}</pre>`;
    }
    panels.push(html`<div class="readmefile"><h3>${name}</h3>${content}</div>`);
  }
  if (panels.length === 0) return html``;
  return html`<section class="documents panesection" id="documents"><h2>${iconText('book')}Documents</h2>${panels}</section>`;
}
function iconText(_n: string): ReturnType<typeof html> { return html``; }

/* eslint-disable-next-line @typescript-eslint/no-unused-vars */
const _never: never | null = null;

/** Repo home / tree page (ref may be :worktree). */
export async function treePage(
  state: AppState, repo: Repo, ref: string, dirPath: string, params: URLSearchParams,
): Promise<string> {
  const isWorktree = ref === ':worktree';
  const base = `/${escapeRepoId(repo.id)}`;
  const def = await defaultBranch(repo);
  const head = await headInfo(repo);
  const branches = await listBranches(repo);
  const tags = await listTags(repo);
  const remotes = await getRemotes(repo, state.config.hostMap);
  const flags = await repoFlags(repo, isWorktree ? (head.branch ?? def) : ref);
  // Resolve sha for badges
  let sha: string | null = null;
  if (!isWorktree) sha = ref && /^[0-9a-f]{4,64}$/.test(ref) ? await verifyCommit(repo, ref).then((x) => x ?? ref) : await verifyCommit(repo, ref);
  if (isWorktree) sha = head.sha;
  const statusEntries = (!repo.isBare && repo.worktreePath) ? await getStatus(repo) : [];
  const dirtyCount = statusEntries.length;
  // Banners
  const banners: Array<ReturnType<typeof html>> = [];
  if (flags.operation) banners.push(banner('warn', html`${flags.operation}`));
  if (repo.isBare) {
    // bare banner in page body below
  }
  if (!isWorktree && head.unborn && !repo.isBare) {
    banners.push(banner('warn', html`Empty repository — no commits yet on <strong>${escapeHtml(head.branch ?? 'HEAD')}</strong>. Remotes and paths are shown below.`));
  }
  if (head.detached) banners.push(banner('info', html`Detached HEAD at <code>${head.sha ? shortSha(head.sha) : ''}</code>`));
  if (flags.shallow) banners.push(banner('info', html`Shallow history — older commits are not available locally.`));
  if (dirtyCount > 0 && !repo.isBare) {
    banners.push(banner('warn', html`${dirtyCount} uncommitted change${dirtyCount === 1 ? '' : 's'} — <a href="${base}/-/status">view status</a> · <a href="${base}/-/tree/%3Aworktree/">browse working tree</a>`));
  }
  // Entries
  interface Row { name: string; path: string; type: TreeEntry['type']; oid: string; size: number; target: string; diskState?: string; deleted?: boolean; state?: string; isNestedRepo?: boolean; childRepoId?: string; mtime?: number; }
  let rows: Row[] = [];
  let lastCommits: Map<string, { sha: string; date: number; author: string; subject: string }> | null = null;
  const includeIgnored = params.get('ignored') === '1';
  if (repo.isBare) {
    if (!sha && !ref) return repoLayout(state, repo, repo.id, 'code', html`<div class="box muted">Bare repository — no ref selected.</div>`);
    const entries = sha || ref ? await listTree(repo, ref, dirPath) : [];
    rows = entries.map((e) => ({ ...e, path: e.path }));
  } else if (isWorktree) {
    const wtEntries = await listWorktreeTree(repo, dirPath, includeIgnored);
    rows = wtEntries.map((e) => {
      const st = statusForPath(statusEntries, e.path);
      // nested repo detection
      const child = [...state.byWorktree.values()].find((r) => r.worktreePath === join(repo.worktreePath ?? '', e.path));
      return { name: e.name, path: e.path, type: e.type, oid: e.oid, size: e.size, target: e.target, state: e.state, deleted: e.deleted, diskState: e.deleted ? 'deleted' : (st ?? e.state), isNestedRepo: Boolean(child), childRepoId: child?.id };
    });
  } else {
    const entries = await listTree(repo, ref, dirPath);
    rows = [];
    for (const e of entries) {
      const badge = await diskBadgeFor(repo, sha, e.path, e.type === 'file' ? e.oid : null, e.type === 'dir', statusEntries);
      rows.push({ ...e, diskState: badge ?? undefined });
    }
  }
  rows = sortEntries(rows);
  // Submodule target text
  for (const r of rows) {
    if (r.type === 'symlink' && !r.target && !isWorktree) {
      const bytes = await readBlobByOid(repo, r.oid);
      if (bytes) r.target = decodeText(bytes).text;
    }
  }
  const fragUrl = !isWorktree && !repo.isBare || (!isWorktree && repo.isBare)
    ? `/_/frag/lastcommits?repo=${encodeURIComponent(repo.id)}&ref=${encodeURIComponent(ref)}&path=${encodeURIComponent(dirPath)}`
    : undefined;
  if (isWorktree) {
    // mtime shown instead of last commit (filetable showMtime mode) - set mtime from lstat
    for (const r of rows) {
      if (repo.worktreePath) {
        try { r.mtime = (await lstat(join(repo.worktreePath, r.path))).mtimeMs; } catch { /* deleted */ }
      }
    }
  }
  const table = fileTable(repo, ref, dirPath, rows as never, { fragUrl: isWorktree ? undefined : fragUrl, showMtime: isWorktree });
  const crumbs = breadcrumbs(repo.id, 'tree', ref, dirPath);
  const latest = (!isWorktree && !head.unborn) ? await latestCommitBar(repo, ref, dirPath) : html``;
  const sidebar = treeSidebar(state, repo, ref, dirPath);
  const isRoot = !dirPath;
  const readme = (!repo.isBare && (isRoot || dirPath)) ? await readmePanel(repo, isWorktree ? (head.branch ?? def ?? 'HEAD') : ref, dirPath, isWorktree) : html``;
  // Consistent inspector on every tree page: full at the root, compact in subdirectories.
  const aboutSidebar = await aboutSidebarHtml(state, repo, ref, sha, isRoot);
  const refNames = [...branches.map((b) => b.short), ...tags.map((t) => t.short), ...((await listRefs(repo, 'refs/remotes')).map((r) => r.short))];
  const extraRefs = repo.isBare ? [] : [{ label: 'Working tree', value: ':worktree' }];
  const currentLabel = isWorktree ? ':worktree' : ref;
  const refBar = html`<div class="refbar">
<span class="toolgroup">${refSelector(repo.id, currentLabel, refNames, extraRefs, 'tree')}
<span class="muted small"><a href="${base}/-/branches">${branches.length} branches</a> · <a href="${base}/-/tags">${tags.length} tags</a></span></span>
<span class="toolsep" aria-hidden="true"></span>
<span class="toolgroup"><button type="button" class="btn" data-finder-open data-repo="${escapeRepoId(repo.id)}" data-ref="${escapeHtml(ref)}">Go to file (t)</button>
<details class="codedropdown"><summary class="btn">Code ▾</summary>
<div class="menu">
${repo.worktreePath ? html`<div>Local path <code>${shortenHome(repo.worktreePath)}</code> ${copyButton(repo.worktreePath)}</div>` : ''}
<div>Clone <code>git clone ${repo.worktreePath ?? repo.gitDir}</code> ${copyButton(`git clone ${repo.worktreePath ?? repo.gitDir}`)}</div>
${remotes.map((r) => html`<div>${escapeHtml(r.name)} <code>${r.redactedFetch}</code> ${copyButton(r.redactedFetch)}</div>`)}
<div><a href="${base}/-/archive/${encodeRef(ref)}.tar.gz">Download .tar.gz</a> · <a href="${base}/-/archive/${encodeRef(ref)}.zip">Download .zip</a></div>
</div>
</details></span>
<span class="toolsep" aria-hidden="true"></span>
<span class="toolgroup"><button type="button" class="btn small" data-pane-toggle="tree-layout:no-source" aria-expanded="true">Files</button>
<button type="button" class="btn small" data-pane-toggle="tree-layout:no-inspector" aria-expanded="true">Inspector</button></span>
<span class="spanauto">${isWorktree ? html`<a class="btn small" href="?ignored=${includeIgnored ? '0' : '1'}">${includeIgnored ? 'Hide ignored' : 'Show ignored'}</a>` : ''}</span>
</div>`;
  const commitShaForPath = sha;
  const pathItems: Array<{ label: string; path?: string; text?: string; badge?: string; badgeHref?: string }> = [];
  const basePath = repo.isBare ? repo.gitDir : join(repo.worktreePath ?? '', dirPath);
  if (repo.isBare) {
    pathItems.push({ label: 'Git dir', path: repo.gitDir, text: `Not checked out (bare repository) — ${shortenHome(repo.gitDir)}` });
  } else {
    pathItems.push({ label: 'Path', path: basePath });
    if (commitShaForPath) {
      const badge = await diskBadgeFor(repo, commitShaForPath, dirPath || '', null, true, statusEntries);
      if (badge) pathItems.push({ label: 'Disk state', text: badge, badge });
    }
    if (repo.worktreePath) pathItems.push({ label: 'Worktree', path: repo.worktreePath });
    pathItems.push({ label: 'Git dir', path: repo.gitDir });
    if (repo.commonDir !== repo.gitDir) pathItems.push({ label: 'Common dir', path: repo.commonDir });
  }
  const nestedNote = isWorktree && rows.some((r) => r.isNestedRepo) ? banner('info', html`Entries marked <span class="badge kind">repo</span> are nested repositories — open them as their own repo.`) : '';
  const bodyInner = html`
<div class="pagehead">${crumbs}</div>
${banners.join('') ? raw(banners.map((b) => b.value).join('')) : ''}
${nestedNote ? (nestedNote as ReturnType<typeof html>) : ''}
${latest}
${refBar}
<div class="treelayout with-inspector" id="tree-layout" data-panes>
${sidebar}
<div class="treemain">
${table}
${readme}
</div>
${aboutSidebar}
</div>`;
  const layoutBody = bodyInner;
  void lastCommits;
  void fileTableSortNote;
  return repoLayout(state, repo, `${repo.id}`, 'code', layoutBody, { pathItems });
}

/** Repository inspector pane. Full at the tree root; compact (no size/contributor/language scans) in subdirectories. */
async function aboutSidebarHtml(state: AppState, repo: Repo, ref: string, sha: string | null, full = true): Promise<ReturnType<typeof html>> {
  const base = `/${escapeRepoId(repo.id)}`;
  const head = await headInfo(repo);
  const flags = await repoFlags(repo, head.branch ?? ref);
  const effRef = head.branch ?? ref;
  const desc = effRef ? await repoDescription(repo, effRef) : '';
  const tl = effRef ? await repoTopicsLicense(repo, effRef) : { topics: [], license: null, homepage: '' };
  const remotes = await getRemotes(repo, state.config.hostMap);
  const statusEntries = repo.isBare ? [] : await getStatus(repo);
  const staged = statusEntries.filter((s) => s.x !== '.' && s.x !== '?' && s.x !== '!').length;
  const modified = statusEntries.filter((s) => s.y !== '.' && s.kind === 'tracked').length;
  const untracked = statusEntries.filter((s) => s.kind === 'untracked').length;
  const conflicted = statusEntries.filter((s) => s.kind === 'conflicted').length;
  const co = await countObjects(repo);
  let trackedBytes = 0;
  if (sha && full) {
    const { listAllFiles } = await import('../../git/tree');
    const all = await listAllFiles(repo, sha);
    trackedBytes = all.reduce((a, f) => a + Math.max(0, f.size), 0);
  }
  const contrib = full && sha ? await contributors(repo, sha).catch(() => []) : [];
  const langs = full && effRef && sha ? await computeLanguages(repo, sha).catch(() => ({ bar: [], below: [], totalBytes: 0, belowBytes: 0 })) : { bar: [], below: [], totalBytes: 0, belowBytes: 0 };
  const upstream = head.branch ? (await listBranches(repo)).find((b) => b.short === head.branch)?.upstream : undefined;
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
${tl.homepage ? html`<p><a href="${escapeHtml(tl.homepage)}">${escapeHtml(tl.homepage)}</a></p>` : ''}
${tl.topics.length ? html`<div class="topics">${tl.topics.map((t) => html`<span class="chip">${t}</span>`)}</div>` : ''}
${tl.license ? html`<div>License: ${tl.license}</div>` : ''}
<div class="small"><a href="#documents">README</a> · <a href="${base}/-/insights">Activity</a></div>
</section>
<section class="aboutsec"><h3>Location</h3>
${repo.worktreePath ? html`<div>Worktree <code>${shortenHome(repo.worktreePath)}</code> ${copyButton(repo.worktreePath, '')}</div>` : ''}
<div>Git dir <code>${shortenHome(repo.gitDir)}</code> ${copyButton(repo.gitDir, '')}</div>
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

/** Blob page. */
export async function blobPage(
  state: AppState, repo: Repo, ref: string, relPath: string, params: URLSearchParams,
): Promise<string> {
  const isWorktree = ref === ':worktree';
  const base = `/${escapeRepoId(repo.id)}`;
  const head = await headInfo(repo);
  const branches = await listBranches(repo);
  const tags = await listTags(repo);
  const refNames = [...branches.map((b) => b.short), ...tags.map((t) => t.short)];
  const sha = isWorktree ? head.sha : await verifyCommit(repo, ref);
  const ext = extOf(relPath);
  // Load content
  let bytes: Uint8Array | null = null;
  let truncated = false;
  let lfs: ReturnType<typeof parseLfsPointer> = null;
  let lfsPresent = false;
  let worktreeSymlinkTarget = '';
  let diskAbsent = false;
  if (isWorktree) {
    if (!repo.worktreePath) return repoLayout(state, repo, relPath, 'code', html`<div class="box muted">Bare repository.</div>`);
    const chk = await validateWorktreePath(repo, relPath);
    if (!chk.ok) {
      const msg = chk.status === 404 ? `“${relPath}” does not exist on disk (deleted tracked file or escaping symlink).` : chk.message;
      return repoLayout(state, repo, relPath, 'code', html`<div class="box"><h2>Working tree</h2><p>${escapeHtml(msg)}</p><p><a href="${base}/-/tree/%3Aworktree/${encPath(relPath.split('/').slice(0, -1).join('/'))}">Back to directory</a> · <a href="${base}/-/blob/${encodeRef(head.branch ?? 'HEAD')}/${encPath(relPath)}">View at HEAD</a></p></div>`);
    }
    if (chk.isSymlink) {
      worktreeSymlinkTarget = chk.linkTarget ?? '';
      const st = await lstat(chk.absPath).catch(() => null);
      if (st && !st.isFile()) {
        bytes = new TextEncoder().encode(worktreeSymlinkTarget);
      }
    }
    const read = await readWorktreeFile(chk.absPath, state.config.maxBlobBytes);
    if (!read) {
      const st = await lstat(chk.absPath);
      return repoLayout(state, repo, relPath, 'code', html`<div class="box muted">Not a regular file (type: ${st.isDirectory() ? 'directory' : 'special file'}). <a href="${base}/-/tree/%3Aworktree/${encPath(relPath)}">Open as tree</a></div>`);
    }
    bytes = read.bytes; truncated = read.truncated;
    void stTypeUnused();
  } else {
    const oidPeek = await blobOidAt(repo, ref, relPath);
    if (!oidPeek) {
      return repoLayout(state, repo, relPath, 'code', html`<div class="box muted">File not found at this ref. It may be a missing object in a partial clone.</div>`);
    }
    bytes = await readBlobByOid(repo, oidPeek);
    if (!bytes) {
      return repoLayout(state, repo, relPath, 'code', html`<div class="box"><h2>Object not available locally</h2><p class="muted">This blob (${shortSha(oidPeek)}) is missing — likely a partial clone (promisor). No fetch was attempted.</p>${pathBar([{ label: 'Worktree', path: repo.worktreePath ?? undefined }, { label: 'Object', text: oidPeek }])}</div>`);
    }
    // LFS handling
    lfs = parseLfsPointer(bytes);
    if (lfs && lfs.oid) {
      const lp = lfsObjectPath(repo, lfs.oid);
      try {
        const lb = await Bun.file(lp).bytes();
        bytes = lb; lfsPresent = true;
      } catch { lfsPresent = false; }
    }
    if (bytes.length > state.config.maxBlobBytes) {
      truncated = true;
      bytes = bytes.slice(0, state.config.maxBlobBytes);
    }
  }
  if (!bytes) return repoLayout(state, repo, relPath, 'code', html`<div class="box muted">Could not read file.</div>`);
  const binary = isBinary(bytes);
  const decoded = binary ? { text: '', note: '' } : decodeText(bytes);
  const text = decoded.text;
  const lineCount = text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0;
  const loc = (!isWorktree && sha) ? undefined : undefined;
  void loc;
  const blobOid = isWorktree ? null : await blobOidAt(repo, ref, relPath);
  const objLoc = blobOid ? await objectLocation(repo, blobOid) : null;
  const diskBadge = !isWorktree && sha && !repo.isBare && repo.worktreePath
    ? await diskBadgeFor(repo, sha, relPath, blobOid, false)
    : null;
  const statusEntries = (!repo.isBare && repo.worktreePath) ? await getStatus(repo) : [];
  const wtState = isWorktree ? (statusForPath(statusEntries, relPath) ?? 'clean') : null;
  const last = !isWorktree ? await lastCommitTouching(repo, ref, relPath).catch(() => null) : null;
  const fileContribCount = !isWorktree && sha ? await countFileContributors(repo, ref, relPath) : 0;
  const langName = langForFile(relPath, text);
  const hljs = hljsLang(langName);
  const isMd = MD_EXT.has(ext);
  const isImg = IMG_EXT.has(ext) || ext === 'svg';
  const isPdf = ext === 'pdf';
  const isCsv = CSV_EXT.has(ext);
  const isIpynb = ext === 'ipynb';
  const viewParam = params.get('view') ?? (isMd ? 'preview' : 'code');
  // Preview rendering
  let previewHtml: ReturnType<typeof html> = html``;
  let hasPreview = false;
  if (!binary && !truncated && lfs === null || (lfs && lfsPresent)) {
    if (isMd) {
      hasPreview = true;
      const md = renderMarkdown(text, (url, isImage) => {
        const joined = url.startsWith('../') ? url : url;
        if (url.startsWith('/')) return url;
        const dir = relPath.includes('/') ? relPath.split('/').slice(0, -1).join('/') : '';
        const resolved = joinPath(dir, decodeURIComponent(url.split('#')[0]));
        if (isImage) return `${base}/-/raw/${encodeRef(ref)}/${encPath(resolved)}`;
        // directory-like link -> tree, else blob
        return `${base}/-/blob/${encodeRef(ref)}/${encPath(resolved)}`;
      });
      previewHtml = html`<div class="md preview">${raw(md)}</div>`;
    } else if (isImg) {
      hasPreview = true;
      previewHtml = html`<div class="imgpreview checker"><img alt="${escapeHtml(relPath)}" src="${base}/-/raw/${encodeRef(ref)}/${encPath(relPath)}"><div class="muted small">${fmtBytes(bytes.length)}</div></div>`;
    } else if (isPdf) {
      hasPreview = true;
      previewHtml = html`<iframe class="pdfpreview" sandbox="allow-scripts" src="${base}/-/raw/${encodeRef(ref)}/${encPath(relPath)}" title="PDF preview"></iframe>`;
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
  const showPreview = viewParam === 'preview' && hasPreview;
  const codeHtml = (!binary && bytes.length > 0) ? codeView(text, hljs) : html``;
  const segLinks = (v: string): string => `${base}/-/blob/${encodeRef(ref)}/${encPath(relPath)}?view=${v}`;
  const remotes = await getRemotes(repo, state.config.hostMap);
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
  const pathItems: Array<{ label: string; path?: string; text?: string; badge?: string; badgeHref?: string }> = [];
  if (!repo.isBare && repo.worktreePath) {
    pathItems.push({ label: 'File', path: join(repo.worktreePath, relPath), badge: diskBadge ?? wtState ?? undefined, badgeHref: diskBadge ? `${base}/-/blob/%3Aworktree/${encPath(relPath)}` : undefined, text: isWorktree ? `on disk: ${wtState}` : undefined });
  } else {
    pathItems.push({ label: 'Git dir', path: repo.gitDir, text: 'Not checked out (bare repository)' });
  }
  if (blobOid) pathItems.push({ label: 'Object', text: blobOid });
  if (objLoc) pathItems.push({ label: 'Location', text: objLoc });
  if (lfs) pathItems.push({ label: 'LFS', text: lfsPresent ? `present (${lfs.oid.slice(0, 12)}…)` : 'not present locally' });
  const headRef = head.branch ?? 'HEAD';
  const historyHref = isWorktree ? `${base}/-/commits/${encodeRef(headRef)}/${encPath(relPath)}` : `${base}/-/commits/${encodeRef(ref)}/${encPath(relPath)}`;
  const seg = (label: string, v: string, active: boolean): ReturnType<typeof html> => html`<a class="seg ${active ? 'active' : ''}" href="${segLinks(v)}">${label}</a>`;
  let mainBody: ReturnType<typeof html>;
  if (binary) {
    mainBody = html`<div class="box"><p>Binary file · ${fmtBytes(bytes.length)}</p><p><a class="btn" href="${base}/-/raw/${encodeRef(ref)}/${encPath(relPath)}?download=1">Download</a> <a class="btn" href="${base}/-/raw/${encodeRef(ref)}/${encPath(relPath)}">Raw</a></p></div>`;
  } else if (truncated && bytes.length === 0) {
    mainBody = html`<div class="box muted">File too large to display.</div>`;
  } else if (lfs && !lfsPresent) {
    mainBody = html`<div class="box"><h3>LFS pointer</h3><pre>${escapeHtml(lfs.raw.slice(0, 1000))}</pre><p class="muted">LFS object not present locally (${lfs.oid ? shortSha(lfs.oid) : 'unknown oid'}).</p></div>`;
  } else {
    mainBody = showPreview ? previewHtml : codeHtml;
    if (truncated) mainBody = html`${mainBody}<div class="box muted">File too large to display fully (${fmtBytes(bytes.length)} shown). <a href="${base}/-/raw/${encodeRef(ref)}/${encPath(relPath)}?download=1">Download raw</a></div>`;
    if (decoded.note) mainBody = html`${mainBody}<div class="muted small">${decoded.note}</div>`;
    if (isWorktree) {
      mainBody = html`${mainBody}<div class="panelead"><a href="${base}/-/status">Changes vs HEAD</a> · <a href="${base}/-/blob/%3Aworktree/${encPath(relPath)}?diff=1">Show diff vs HEAD</a></div>`;
      if (params.get('diff') === '1') {
        const { diffWorktree } = await import('../../git/diff');
        const all = await diffWorktree(repo, false, { maxDiffBytes: state.config.maxDiffBytes });
        const mine = all.filter((f) => f.newPath === relPath || f.oldPath === relPath);
        if (mine.length) {
          const { diffView } = await import('../components/diffview');
          mainBody = html`${mainBody}${diffView(repo, mine, { ctxTag: 'wt', viewNewRef: ref })}`;
        } else mainBody = html`${mainBody}<div class="muted">No changes vs HEAD (new/untracked file or clean).</div>`;
      }
    }
  }
  const body = html`
<div class="pagehead">${breadcrumbs(repo.id, 'blob', ref, relPath)} ${kindBadges(repo)}</div>
${last ? html`<div class="latestcommit panelead">${avatar(last.authorEmail, last.authorName, 24)} <a href="${base}/-/commit/${last.sha}">${last.subject}</a> <span class="muted small">${last.authorName} · ${relTime(last.committerDate)} · ${fileContribCount} contributors</span></div>` : ''}
<div class="blobbar">
${hasPreview ? html`<span class="segmented" role="group" aria-label="View">${seg('Preview', 'preview', showPreview)}${seg('Code', 'code', !showPreview)}</span>` : ''}
<span class="toolgroup">${refSelector(repo.id, ref, refNames, repo.isBare ? [] : [{ label: 'Working tree', value: ':worktree' }], 'blob')}</span>
<span class="toolsep" aria-hidden="true"></span>
<span class="toolgroup"><a class="btn small" href="${base}/-/blame/${encodeRef(ref)}/${encPath(relPath)}">Blame</a>
<button type="button" class="btn small" data-pane-toggle="tree-layout:no-source" aria-expanded="true">Files</button></span>
<span class="toolsep" aria-hidden="true"></span>
<span class="toolgroup"><a class="btn small" href="${base}/-/raw/${encodeRef(ref)}/${encPath(relPath)}">Raw</a>
${copyButton(text, 'Copy contents')}
<a class="btn small" href="${base}/-/raw/${encodeRef(ref)}/${encPath(relPath)}?download=1">Download</a>
${sha && !isWorktree ? html`<a class="btn small" href="${base}/-/blob/${sha}/${encPath(relPath)}">Permalink</a>` : ''}
${remoteFileUrl ? html`<a class="btn small" href="${remoteFileUrl}">View on remote</a>` : notPushed ? html`<span class="muted small" title="This commit is not on any remote-tracking branch">not pushed to remote</span>` : ''}</span>
<span class="spanauto"><label class="muted small"><input type="checkbox" data-wrap-toggle> Soft wrap</label></span>
</div>
<div class="treelayout" id="tree-layout" data-panes>
${treeSidebar(state, repo, ref, relPath.split('/').slice(0, -1).join('/'))}
<div class="treemain">${mainBody}</div>
</div>
<div class="panebottom"><span class="muted small">${lineCount} lines (${fmtBytes(bytes.length)})${worktreeSymlinkTarget ? html` · symlink → ${worktreeSymlinkTarget}` : ''}</span><a class="btn small" href="${historyHref}">History</a></div>`;
  void diskAbsent;
  return repoLayout(state, repo, relPath, 'code', body, { pathItems });
}

function stTypeUnused(): void { /* placeholder */ }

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
  const shown = lines.slice(0, 1000);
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

function ipynbPreview(text: string): ReturnType<typeof html> {
  try {
    const nb = JSON.parse(text) as { cells?: Array<{ cell_type?: string; source?: unknown; outputs?: Array<{ text?: unknown; data?: Record<string, string> }> }> };
    const parts: Array<ReturnType<typeof html>> = [];
    for (const cell of nb.cells ?? []) {
      const src = Array.isArray(cell.source) ? (cell.source as string[]).join('') : String(cell.source ?? '');
      if (cell.cell_type === 'markdown') parts.push(html`<div class="md">${raw(renderMarkdown(src))}</div>`);
      else if (cell.cell_type === 'code') {
        parts.push(html`<pre class="ipynbcode">${src}</pre>`);
        for (const o of cell.outputs ?? []) {
          if (typeof o.text === 'string') parts.push(html`<pre class="ipynbout">${o.text}</pre>`);
          else if (o.data && typeof o.data['image/png'] === 'string') parts.push(html`<img alt="output" src="data:image/png;base64,${o.data['image/png']}">`);
          else if (o.data && typeof o.data['text/plain'] === 'string') parts.push(html`<pre class="ipynbout">${o.data['text/plain']}</pre>`);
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
  const ignore = params.get('ignore') !== '0';
  let lines: Awaited<ReturnType<typeof blame>>;
  if (isWorktree) {
    lines = await blame(repo, null, relPath, ignore);
  } else {
    lines = await blame(repo, ref, relPath, ignore);
  }
  if (lines.length > 20000) {
    return repoLayout(state, repo, relPath, 'code', html`<div class="box muted">Blame refused for very large files (${lines.length} lines). <a href="${base}/-/blob/${encodeRef(ref)}/${encPath(relPath)}">View Code</a></div>`);
  }
  const oid = isWorktree ? null : await blobOidAt(repo, ref, relPath);
  const sha = isWorktree ? null : await verifyCommit(repo, ref);
  const objLoc = oid ? await objectLocation(repo, oid) : null;
  const pathItems: Array<{ label: string; path?: string; text?: string }> = [];
  if (repo.worktreePath && !repo.isBare) pathItems.push({ label: 'File', path: join(repo.worktreePath, relPath) });
  else pathItems.push({ label: 'Git dir', path: repo.gitDir, text: 'Not checked out (bare repository)' });
  if (oid) pathItems.push({ label: 'Object', text: oid });
  if (objLoc) pathItems.push({ label: 'Location', text: objLoc });
  const branches = await listBranches(repo); const tags = await listTags(repo);
  const body = html`
<div class="pagehead">${breadcrumbs(repo.id, 'blame', ref, relPath)}</div>
<div class="blobbar">
<span class="toolgroup"><a class="btn small" href="${base}/-/blob/${encodeRef(ref)}/${encPath(relPath)}">Code</a>
${refSelector(repo.id, ref, [...branches.map((b) => b.short), ...tags.map((t) => t.short)], repo.isBare ? [] : [{ label: 'Working tree', value: ':worktree' }], 'blame')}</span>
<span class="toolsep" aria-hidden="true"></span>
<span class="toolgroup"><a class="btn small" href="${base}/-/blame/${encodeRef(ref)}/${encPath(relPath)}?ignore=${ignore ? '0' : '1'}">${ignore ? 'Show ignored revisions' : 'Apply .git-blame-ignore-revs'}</a>
<span class="muted small">${lines.length} lines</span></span>
</div>
${blameView(repo, lines, ref)}`;
  void sha;
  return repoLayout(state, repo, `Blame ${relPath}`, 'code', body, { pathItems });
}
