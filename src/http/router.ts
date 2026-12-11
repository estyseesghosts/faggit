/** Path parsing, repo-id/ref/path resolution, dispatch. */
import type { AppState, Repo } from '../context';
import { htmlResponse, jsonResponse, rawResponse, notFound, errorPage, redirect, safeRedirectTarget, etagMatches, streamResponse } from './respond';
import { checkRequest, withSecurity, HTML_CSP } from './security';
import { discover } from '../git/discover';
import { homePage, homeActivityFragment } from '../render/pages/home';
import { treePage, blobPage, blamePage } from '../render/pages/repo';
import { commitsPage, commitPage, comparePage } from '../render/pages/commits';
import { branchesPage, bookmarksPage, tagsPage, tagDetailPage } from '../render/pages/branchesTags';
import { statusPage, stashesPage, stashDetailPage, worktreesPage, workspacesPage, operationsPage, operationPage, nestedPage, reflogPage, aboutPage } from '../render/pages/localPages';
import { insightsPage, languagesPage, contributorsPage, activityPage, codeFrequencyFragment, globalActivityPage } from '../render/pages/insights';
import { repoSearchPage, globalSearchPage } from '../render/pages/search';
import { lastCommitsFragment, treeFragment, containedFragment, linesFragment, filesJson, loadDiffFragment } from '../render/pages/fragments';
import { listBranches, listTags, listRemotesRefs, verifyCommit, defaultBranch, splitRefPath, headInfo } from '../git/refs';
import { jjBookmarks, jjHead, resolveJjRev } from '../jj/meta';
import { runGit, runGitStream } from '../git/exec';
import { targetOf, escapeRepoId } from '../git/repo';
import { readBlobByOid, blobOidAt, parseLfsPointer, lfsObjectPath, rawContentType } from '../git/blob';
import { runGrep } from '../git/grep';
import { treeEntryAt } from '../git/tree';
import { validateWorktreePath } from '../fs/worktree';
import { escapeHtml, encodePath } from '../render/html';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';

/** Static assets served from state. */
function staticResponse(state: AppState, name: string, req: Request): Response {
  const map: Record<string, { body: string | Uint8Array; type: string }> = {
    'app.js': { body: state.appJs, type: 'application/javascript; charset=utf-8' },
    'hljs.js': { body: state.hljsJs, type: 'application/javascript; charset=utf-8' },
    'app.css': { body: state.appCss, type: 'text/css; charset=utf-8' },
    'hljs.css': { body: state.hljsCss, type: 'text/css; charset=utf-8' },
    'icons.svg': { body: state.iconsSvg, type: 'image/svg+xml' },
  };
  // Binary fonts (geist-sans.ttf / geist-mono.ttf), keyed by served name.
  for (const [fontName, body] of Object.entries(state.fonts)) {
    map[fontName] = { body, type: 'font/ttf' };
  }
  const hit = map[name];
  if (!hit) return notFound('Static asset not found');
  const etag = `"${state.staticHash}-${name}"`;
  if (etagMatches(req.headers.get('if-none-match'), etag)) return new Response(null, { status: 304, headers: { ETag: etag } });
  // Uint8Array bodies are accepted by Response at runtime (see RawBody in respond.ts).
  return withSecurity(new Response(hit.body as BodyInit, { headers: { 'Content-Type': hit.type, ETag: etag, 'Cache-Control': 'public, max-age=3600' } }), HTML_CSP);
}

/** Candidate ref names for a repo (computed fresh, small). */
async function candidateRefs(repo: Repo): Promise<string[]> {
  const [b, t, r] = await Promise.all([listBranches(repo), listTags(repo), listRemotesRefs(repo)]);
  const names = new Set<string>();
  names.add('HEAD');
  for (const x of [...b, ...t, ...r]) { names.add(x.short); names.add(x.fullRef); }
  // jj names: bookmarks (which may contain slashes), remote bookmarks and
  // the working-copy revs. Resolved through jj, not git, in resolveRefPath.
  if (repo.jj) {
    const bookmarks = await jjBookmarks(repo).catch(() => []);
    for (const bm of bookmarks) {
      names.add(bm.name);
      if (bm.remote) names.add(`${bm.name}@${bm.remote}`);
    }
    names.add('@');
    names.add('@-');
  }
  return [...names];
}

/** Resolves ref+path segments via longest-prefix candidate match, falling back to sha verify. */
export async function resolveRefPath(
  repo: Repo, segments: string[],
): Promise<{ ref: string; path: string; sha: string | null } | null> {
  if (segments.length === 0) return null;
  if (segments[0] === ':worktree') {
    return { ref: ':worktree', path: segments.slice(1).join('/'), sha: (await headInfo(repo)).sha };
  }
  const candidates = await candidateRefs(repo);
  const split = splitRefPath(segments, candidates);
  if (split) {
    const jjSha = repo.jj ? await resolveJjRev(repo, split.ref) : null;
    const sha = jjSha ?? await verifyCommit(repo, split.ref);
    return { ref: split.ref, path: split.rest.join('/'), sha };
  }
  // jj repos: a single-segment change id, @ or @- resolves through jj
  // first (git would read '@' as HEAD, which is @- in a colocated repo).
  if (repo.jj) {
    const first = segments[0] ?? '';
    const jjSha = await resolveJjRev(repo, first);
    if (jjSha) return { ref: first, path: segments.slice(1).join('/'), sha: jjSha };
  }
  // Try longest prefix verifying as commit (sha or expression).
  for (let n = segments.length; n >= 1; n--) {
    const cand = segments.slice(0, n).join('/');
    const sha = await verifyCommit(repo, cand);
    if (sha) return { ref: cand, path: segments.slice(n).join('/'), sha };
  }
  return null;
}

type ResolvedRefPath = NonNullable<Awaited<ReturnType<typeof resolveRefPath>>>;

/** Splits URL path into decoded segments. */
function segmentsOf(url: URL): string[] {
  return url.pathname.split('/').filter((s) => s.length > 0).map((s) => {
    try { return decodeURIComponent(s); } catch { return s; }
  });
}

/** Rejects .git / dot-segment worktree paths with 400 (containment, §10.4). */
function badWorktreePath(relPath: string): Response | null {
  if (!relPath) return null;
  const segs = relPath.split('/');
  if (segs[0] === '.git' || segs.some((s) => s === '..' || s === '.')) {
    return errorPage('Rejected path', 'Paths inside .git or with dot segments are not accessible in the working tree view.', 400);
  }
  return null;
}

/**
 * Resolves afterView segments, optionally rejecting bad worktree paths.
 * Returns the resolved ref/path or the error response to send.
 */
async function resolveForView(
  repo: Repo, afterView: string[], rejectBadWorktreePath: boolean,
): Promise<{ resolved: ResolvedRefPath } | { error: Response }> {
  const resolved = await resolveRefPath(repo, afterView);
  if (!resolved) return { error: notFound('Ref not found') };
  if (rejectBadWorktreePath && resolved.ref === ':worktree') {
    const bad = badWorktreePath(resolved.path);
    if (bad) return { error: bad };
  }
  return { resolved };
}

/**
 * Opens a validated worktree file with O_NOFOLLOW|O_NONBLOCK and streams
 * from the handle. A symlink swapped in after validation fails with ELOOP
 * instead of being followed (TOCTOU-safe; mirrors readWorktreeFile in
 * fs/worktree.ts), and fstat on the handle proves a regular file.
 */
async function openWorktreeStream(absPath: string): Promise<{ stream: ReadableStream<Uint8Array>; etag: string } | { error: string }> {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let handle;
  try {
    handle = await open(absPath, flags);
  } catch (err) {
    // ELOOP: final component is (now) a symlink; ENOENT etc.: vanished.
    const code = err instanceof Error && 'code' in err ? String((err as NodeJS.ErrnoException).code ?? '') : '';
    return { error: code === 'EACCES' || code === 'EPERM' ? 'Not readable' : 'Not a regular file' };
  }
  const st = await handle.stat().catch(() => null);
  if (!st || !st.isFile()) {
    await handle.close().catch(() => undefined);
    return { error: 'Not a regular file' };
  }
  const etag = `"${st.size}-${Math.floor(st.mtimeMs)}"`;
  let closed = false;
  const closeHandle = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    await handle.close().catch(() => undefined);
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const buf = Buffer.allocUnsafe(64 * 1024);
        const { bytesRead } = await handle.read(buf, 0, buf.length, null);
        if (bytesRead === 0) {
          controller.close();
          await closeHandle();
        } else {
          controller.enqueue(new Uint8Array(buf.subarray(0, bytesRead)));
        }
      } catch (e) {
        try { controller.error(e instanceof Error ? e : new Error('Read failed')); } catch { /* reader already cancelled */ }
        await closeHandle();
      }
    },
    async cancel() { await closeHandle(); },
  });
  return { stream, etag };
}

/** Raw file bytes for a repo ref/path (streamed via exec for committed, disk for worktree). */
async function rawBytes(repo: Repo, ref: string, relPath: string): Promise<{ kind: 'bytes'; bytes: Uint8Array; etag: string } | { kind: 'stream'; stream: ReadableStream<Uint8Array>; etag: string } | { kind: 'error'; status: number; message: string }> {
  if (ref === ':worktree') {
    if (!repo.worktreePath) return { kind: 'error', status: 404, message: 'Bare repository' };
    const chk = await validateWorktreePath(repo, relPath);
    if (!chk.ok) return { kind: 'error', status: chk.status, message: chk.message };
    const opened = await openWorktreeStream(chk.absPath);
    if ('error' in opened) return { kind: 'error', status: 404, message: opened.error };
    return { kind: 'stream', stream: opened.stream, etag: opened.etag };
  }
  const oid = await blobOidAt(repo, ref, relPath);
  if (!oid) return { kind: 'error', status: 404, message: 'Object not available locally or path not found' };
  // LFS?
  const peek = await readBlobByOid(repo, oid);
  if (!peek) return { kind: 'error', status: 404, message: 'Object not available locally' };
  const lfs = parseLfsPointer(peek);
  if (lfs && lfs.oid) {
    const lp = lfsObjectPath(repo, lfs.oid);
    try {
      const b = await Bun.file(lp).bytes();
      return { kind: 'bytes', bytes: b, etag: `"${lfs.oid}"` };
    } catch { /* fall through to pointer bytes */ }
  }
  return { kind: 'stream', stream: runGitStream(targetOf(repo), ['cat-file', '-p', oid]), etag: `"${oid}"` };
}

/** Request context shared by handlers. */
interface ReqCtx {
  state: AppState;
  req: Request;
  url: URL;
  segs: string[];
}

/** Repo-scoped request context. */
interface RepoCtx extends ReqCtx {
  repo: Repo;
  afterView: string[];
}

type Handler = (ctx: ReqCtx) => Promise<Response>;
type RepoHandler = (ctx: RepoCtx) => Promise<Response>;

/** Redirects a bare repo URL to its default-branch tree. */
async function defaultTreeRedirect(repo: Repo): Promise<Response> {
  // jj repos open on the working-copy commit @ (git's HEAD is @-, not @).
  if (repo.jj) {
    const head = await jjHead(repo).catch(() => null);
    if (head?.commitId) return redirect(`/${escapeRepoId(repo.id)}/-/tree/${encodePath(head.commitId)}/`);
  }
  const def = await defaultBranch(repo);
  const target = def ? `/${escapeRepoId(repo.id)}/-/tree/${encodePath(def)}/` : `/${escapeRepoId(repo.id)}/-/tree/HEAD/`;
  return redirect(target);
}

/** `/_/static/<name>` (GET/HEAD). */
async function handleStatic(ctx: ReqCtx): Promise<Response> {
  const resp = staticResponse(ctx.state, ctx.segs[2] ?? '', ctx.req);
  return ctx.req.method === 'HEAD' ? new Response(null, { status: resp.status, headers: resp.headers }) : resp;
}

/**
 * `/_/rescan` — POST only. Rescanning mutates server state (discovered repos),
 * so it must not ride on GET/HEAD (SPEC §5.3: no endpoint performs a side
 * effect on GET). Host/Sec-Fetch checks in checkRequest still apply.
 * The Home "Rescan" control is a POST form (render/pages/home.ts).
 */
async function handleRescan(ctx: ReqCtx): Promise<Response> {
  if (ctx.req.method !== 'POST') return errorPage('405 Method Not Allowed', 'Rescan requires POST.', 405);
  await discover(ctx.state);
  // Object caches keyed by sha remain valid (spec default: do not clear).
  return redirect(safeRedirectTarget(ctx.url.searchParams.get('back')));
}

/** `/_/repo?path=<abs>` — dash-segment repo workaround redirect. */
async function handleRepoByPath(ctx: ReqCtx): Promise<Response> {
  const p = ctx.url.searchParams.get('path');
  if (!p) return notFound('Missing path');
  const repo = ctx.state.repos.find((r) => r.worktreePath === p || r.gitDir === p);
  if (!repo) return notFound('Repository not found for path');
  return redirect(`/${escapeRepoId(repo.id)}`);
}

/** Streamed global code search: chunked HTML fragments per repo. */
function streamedCodeSearch(state: AppState, q: string): Response {
  const encoder = new TextEncoder();
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let settled = false;
      const emit = (s: string): void => { if (!cancelled) controller.enqueue(encoder.encode(s)); };
      const closeOnce = (): void => {
        if (settled) return;
        settled = true;
        try { controller.close(); } catch { /* stream already cancelled by the reader */ }
      };
      try {
        emit(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Search · gitshelf</title><link rel="stylesheet" href="/_/static/app.css"></head><body><main class="container"><h1>Code search: ${escapeHtml(q)}</h1>`);
        const t0 = Date.now();
        let total = 0;
        for (const repo of state.repos) {
          if (cancelled || Date.now() - t0 > 15000 || total >= 2000) break;
          const head = await headInfo(repo);
          const ref = head.branch ?? 'HEAD';
          const res = await runGrep(repo, { query: q, ref }).catch(() => ({ matches: [], truncated: false }));
          if (res.matches.length) {
            total += res.matches.length;
            const byFile = new Map<string, typeof res.matches>();
            for (const m of res.matches) { const l = byFile.get(m.path) ?? []; l.push(m); byFile.set(m.path, l); }
            let chunk = `<section class="box"><h3><a href="/${escapeRepoId(repo.id)}">${escapeHtml(repo.id)}</a></h3>`;
            for (const [file, ms] of [...byFile.entries()].slice(0, 20)) {
              chunk += `<div><a href="/${escapeRepoId(repo.id)}/-/blob/${encodePath(ref)}/${encodePath(file)}">${escapeHtml(file)}</a>`;
              for (const m of ms.slice(0, 5)) chunk += `<div class="searchline"><code>${m.line}</code> ${escapeHtml(m.text.trim())}</div>`;
              chunk += `</div>`;
            }
            chunk += `</section>`;
            emit(chunk);
          }
        }
        if (!cancelled) {
          emit(`<p><a href="/_/search?q=${encodeURIComponent(q)}">Repository results</a></p></main></body></html>`);
        }
        closeOnce();
      } catch (e) {
        if (!settled && !cancelled) {
          settled = true;
          try { controller.error(e instanceof Error ? e : new Error('Code search failed')); } catch { /* stream already cancelled */ }
        }
      }
    },
    cancel() { cancelled = true; },
  });
  return streamResponse(stream, 'text/html; charset=utf-8');
}

/** `/_/search` — global search, optionally streamed code search. */
async function handleGlobalSearch(ctx: ReqCtx): Promise<Response> {
  const q = ctx.url.searchParams.get('q') ?? '';
  const code = ctx.url.searchParams.get('code') === '1';
  if (code && q) return streamedCodeSearch(ctx.state, q);
  return htmlResponse(await globalSearchPage(ctx.state, ctx.url.searchParams));
}

/** `/_/activity`. */
async function handleGlobalActivity(ctx: ReqCtx): Promise<Response> {
  return htmlResponse(await globalActivityPage(ctx.state, ctx.url.searchParams));
}

/** `/_/frag/<name>?repo=<id>&…`. */
async function handleFragment(ctx: ReqCtx): Promise<Response> {
  const fragName = ctx.segs[2] ?? '';
  // Home activity is global (no repo) and must not require a repo lookup.
  if (fragName === 'homeactivity') {
    return htmlResponse(await homeActivityFragment(ctx.state, ctx.url.searchParams));
  }
  const repo = ctx.state.byId.get(ctx.url.searchParams.get('repo') ?? '');
  if (!repo) return notFound('Repository not found for fragment');
  const ref = ctx.url.searchParams.get('ref') ?? '';
  const path = ctx.url.searchParams.get('path') ?? '';
  switch (fragName) {
    case 'lastcommits':
      return htmlResponse(await lastCommitsFragment(repo, ref, path));
    case 'tree':
      return htmlResponse(await treeFragment(ctx.state, repo, ref, path));
    case 'contained':
      return htmlResponse(await containedFragment(repo, ctx.url.searchParams.get('sha') ?? ''));
    case 'lines': {
      const from = Number(ctx.url.searchParams.get('from') ?? '1');
      const to = Number(ctx.url.searchParams.get('to') ?? '1');
      return htmlResponse(await linesFragment(repo, ctx.url.searchParams.get('blob') ?? '', from, to));
    }
    case 'files': {
      const body = await filesJson(repo, ref);
      return jsonResponse(JSON.parse(body) as unknown, ctx.req);
    }
    case 'codefreq':
      return htmlResponse(await codeFrequencyFragment(repo, ref));
    case 'diff-file':
      return htmlResponse(await loadDiffFragment(ctx.state, repo, ctx.url.searchParams.get('sha') ?? '', path));
    default:
      return notFound('Unknown fragment');
  }
}

/** Underscore-area dispatch (`/_/<area>/…`). Unknown areas fall through to repo resolution. */
const underscoreHandlers = new Map<string, Handler>([
  ['static', handleStatic],
  ['rescan', handleRescan],
  ['repo', handleRepoByPath],
  ['search', handleGlobalSearch],
  ['activity', handleGlobalActivity],
  ['frag', handleFragment],
]);

/** `/-/archive/<ref>.tar.gz|.zip`. */
async function handleArchive(ctx: RepoCtx): Promise<Response> {
  const { repo, afterView } = ctx;
  const spec = afterView.join('/');
  const isZip = spec.endsWith('.zip');
  const refPart = spec.replace(/\.(tar\.gz|zip)$/, '');
  const sha = await verifyCommit(repo, refPart).catch(() => null);
  if (!sha) return notFound('Archive ref not found');
  const stream = runGitStream(targetOf(repo), ['archive', `--format=${isZip ? 'zip' : 'tar'}`, refPart], 60000);
  // Flatten ref separators so the download name stays a single basename.
  const flatRef = refPart.replace(/[\\/]/g, '-');
  if (!isZip) {
    const gz = new CompressionStream('gzip');
    // Lib.dom types CompressionStream over BufferSource; runtime streams carry Uint8Array chunks.
    const combined = stream.pipeThrough(gz as TransformStream<Uint8Array, Uint8Array>);
    return rawResponse(combined, 'application/gzip', { download: true, filename: `${repo.name}-${flatRef}.tar.gz`, req: ctx.req });
  }
  return rawResponse(stream, 'application/zip', { download: true, filename: `${repo.name}-${flatRef}.zip`, req: ctx.req });
}

/** `/-/tree/<ref>/<path?>`. */
async function handleTree(ctx: RepoCtx): Promise<Response> {
  const { repo, afterView } = ctx;
  const result = await resolveForView(repo, afterView, true);
  if ('error' in result) return result.error;
  const { resolved } = result;
  // If path resolves to a file, redirect to blob.
  if (resolved.path && resolved.ref !== ':worktree') {
    const entry = await treeEntryAt(repo, resolved.ref, resolved.path).catch(() => null);
    if (entry && entry.type !== 'dir' && entry.type !== 'submodule') {
      return redirect(`/${escapeRepoId(repo.id)}/-/blob/${encodePath(resolved.ref)}/${encodePath(resolved.path)}`);
    }
  } else if (resolved.path && resolved.ref === ':worktree' && repo.worktreePath) {
    try {
      const st = await lstat(join(repo.worktreePath, resolved.path));
      if (st.isFile()) return redirect(`/${escapeRepoId(repo.id)}/-/blob/%3Aworktree/${encodePath(resolved.path)}`);
    } catch { /* deleted file: tree listing still lists it via ls-files */ }
  }
  return htmlResponse(await treePage(ctx.state, repo, resolved.ref, resolved.path, ctx.url.searchParams));
}

/** `/-/blob/<ref>/<path>`. */
async function handleBlob(ctx: RepoCtx): Promise<Response> {
  const result = await resolveForView(ctx.repo, ctx.afterView, true);
  if ('error' in result) return result.error;
  return htmlResponse(await blobPage(ctx.state, ctx.repo, result.resolved.ref, result.resolved.path, ctx.url.searchParams));
}

/** `/-/raw/<ref>/<path>`. */
async function handleRaw(ctx: RepoCtx): Promise<Response> {
  const { repo, afterView } = ctx;
  const result = await resolveForView(repo, afterView, false);
  if ('error' in result) return result.error;
  const { resolved } = result;
  const res = await rawBytes(repo, resolved.ref, resolved.path);
  if (res.kind === 'error') return errorPage('Not found', res.message, res.status);
  const isShaRef = /^[0-9a-f]{40}$/.test(resolved.ref) || (resolved.sha !== null && resolved.ref === resolved.sha);
  const cacheControl = isShaRef ? 'public, max-age=31536000, immutable' : 'no-cache';
  const filename = resolved.path.split('/').pop() ?? 'file';
  const download = ctx.url.searchParams.get('download') === '1';
  if (res.kind === 'bytes') {
    return rawResponse(res.bytes, rawContentType(resolved.path), { etag: res.etag, cacheControl, download, filename, req: ctx.req });
  }
  return rawResponse(res.stream, rawContentType(resolved.path), { etag: res.etag, cacheControl, download, filename, req: ctx.req });
}

/** `/-/blame/<ref>/<path>`. */
async function handleBlame(ctx: RepoCtx): Promise<Response> {
  const result = await resolveForView(ctx.repo, ctx.afterView, true);
  if ('error' in result) return result.error;
  return htmlResponse(await blamePage(ctx.state, ctx.repo, result.resolved.ref, result.resolved.path, ctx.url.searchParams));
}

/** `/-/commits/<ref>/<path?>`. */
async function handleCommits(ctx: RepoCtx): Promise<Response> {
  const { repo, afterView } = ctx;
  // Capture :worktree before any ref reassignment (it previously was
  // overwritten by the default branch, making this redirect unreachable).
  if (afterView[0] === ':worktree') return redirect(`/${escapeRepoId(repo.id)}/-/status`);
  let ref = afterView[0] ?? '';
  let relPath = '';
  if (!ref) {
    ref = (await defaultBranch(repo)) ?? 'HEAD';
  } else {
    const resolved = await resolveRefPath(repo, afterView);
    if (resolved) { ref = resolved.ref; relPath = resolved.path; }
    else relPath = afterView.slice(1).join('/');
  }
  return htmlResponse(await commitsPage(ctx.state, repo, ref, relPath, ctx.url.searchParams));
}

/** `/-/graph/<ref>` — commits view with the graph enabled. */
async function handleGraph(ctx: RepoCtx): Promise<Response> {
  const refSeg = ctx.afterView.join('/');
  return redirect(`/${escapeRepoId(ctx.repo.id)}/-/commits/${encodePath(refSeg)}?graph=1`);
}

/** `/-/commit/<sha>[.patch|.diff]`. */
async function handleCommit(ctx: RepoCtx): Promise<Response> {
  const { repo, afterView } = ctx;
  const spec = afterView.join('/');
  if (spec.endsWith('.patch') || spec.endsWith('.diff')) {
    const shaPart = spec.replace(/\.(patch|diff)$/, '');
    const sha = await verifyCommit(repo, shaPart);
    if (!sha) return notFound('Commit not found');
    if (spec.endsWith('.patch')) {
      const r = await runGit(targetOf(repo), ['format-patch', '--stdout', '-1', sha], { maxBytes: 64 * 1024 * 1024 });
      if (!r.ok) return errorPage('Error', 'Could not generate patch', 500);
      return rawResponse(r.stdout, 'text/plain; charset=utf-8', { etag: `"${sha}.patch"`, filename: `${sha.slice(0, 7)}.patch`, download: true, req: ctx.req });
    }
    const r = await runGit(targetOf(repo), ['diff-tree', '-p', sha], { maxBytes: 64 * 1024 * 1024 });
    if (!r.ok) return errorPage('Error', 'Could not generate diff', 500);
    return rawResponse(r.stdout, 'text/plain; charset=utf-8', { etag: `"${sha}.diff"`, filename: `${sha.slice(0, 7)}.diff`, download: true, req: ctx.req });
  }
  return htmlResponse(await commitPage(ctx.state, repo, spec, ctx.url.searchParams));
}

/** `/-/compare/<spec>` (spec may be empty for the picker). */
async function handleCompare(ctx: RepoCtx): Promise<Response> {
  const spec = ctx.afterView.length ? ctx.afterView.join('/') : null;
  if (!spec && !ctx.url.searchParams.get('base') && !ctx.url.searchParams.get('head')) {
    return htmlResponse(await comparePage(ctx.state, ctx.repo, null, ctx.url.searchParams));
  }
  return htmlResponse(await comparePage(ctx.state, ctx.repo, spec, ctx.url.searchParams));
}

/** `/-/insights[/<sub>]`. */
async function handleInsights(ctx: RepoCtx): Promise<Response> {
  const { repo, afterView } = ctx;
  const sub = afterView[0] ?? '';
  if (sub === 'languages') return htmlResponse(await languagesPage(ctx.state, repo, ctx.url.searchParams.get('ref')));
  if (sub === 'contributors') return htmlResponse(await contributorsPage(ctx.state, repo, ctx.url.searchParams.get('ref')));
  if (sub === 'activity') return htmlResponse(await activityPage(ctx.state, repo, ctx.url.searchParams.get('ref')));
  if (sub === 'code-frequency') {
    const ref = ctx.url.searchParams.get('ref') ?? (await defaultBranch(repo)) ?? 'HEAD';
    const body = await codeFrequencyFragment(repo, ref);
    return htmlResponse(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Code frequency</title><link rel="stylesheet" href="/_/static/app.css"></head><body><main class="container"><h1>Code frequency</h1>${body}<p><a href="/${escapeRepoId(repo.id)}/-/insights">Insights</a></p></main></body></html>`);
  }
  const refParam = afterView.length ? afterView.join('/') : ctx.url.searchParams.get('ref');
  return htmlResponse(await insightsPage(ctx.state, repo, refParam));
}

/** Repo view dispatch (`/<repo>/-/<view>/…`). */
const repoViewHandlers = new Map<string, RepoHandler>([
  ['archive', handleArchive],
  ['tree', handleTree],
  ['blob', handleBlob],
  ['raw', handleRaw],
  ['blame', handleBlame],
  ['commits', handleCommits],
  ['graph', handleGraph],
  ['commit', handleCommit],
  ['compare', handleCompare],
  ['branches', async (ctx) => htmlResponse(await branchesPage(ctx.state, ctx.repo, ctx.url.searchParams))],
  ['bookmarks', async (ctx) => htmlResponse(await bookmarksPage(ctx.state, ctx.repo, ctx.url.searchParams))],
  ['operations', async (ctx) => ctx.afterView.length === 0
    ? htmlResponse(await operationsPage(ctx.state, ctx.repo, ctx.url.searchParams))
    : htmlResponse(await operationPage(ctx.state, ctx.repo, ctx.afterView.join('/')))],
  ['workspaces', async (ctx) => htmlResponse(await workspacesPage(ctx.state, ctx.repo))],
  ['tags', async (ctx) => ctx.afterView.length === 0
    ? htmlResponse(await tagsPage(ctx.state, ctx.repo, ctx.url.searchParams))
    : htmlResponse(await tagDetailPage(ctx.state, ctx.repo, ctx.afterView.join('/')))],
  ['stashes', async (ctx) => htmlResponse(await stashesPage(ctx.state, ctx.repo, ctx.url.searchParams))],
  ['stash', async (ctx) => {
    const n = Number(ctx.afterView[0] ?? '0');
    return htmlResponse(await stashDetailPage(ctx.state, ctx.repo, Number.isFinite(n) ? n : 0));
  }],
  ['worktrees', async (ctx) => htmlResponse(await worktreesPage(ctx.state, ctx.repo))],
  ['nested', async (ctx) => htmlResponse(await nestedPage(ctx.state, ctx.repo))],
  ['reflog', async (ctx) => htmlResponse(await reflogPage(ctx.state, ctx.repo, ctx.url.searchParams))],
  ['status', async (ctx) => htmlResponse(await statusPage(ctx.state, ctx.repo, ctx.url.searchParams))],
  ['about', async (ctx) => htmlResponse(await aboutPage(ctx.state, ctx.repo))],
  ['search', async (ctx) => htmlResponse(await repoSearchPage(ctx.state, ctx.repo, ctx.url.searchParams))],
  ['insights', handleInsights],
]);

/** Finds the repo for a path: longest prefix that is a known repo id followed by end or `-`. */
function resolveRepo(state: AppState, segs: string[]): { repo: Repo; rest: string[] } | null {
  for (let i = segs.length; i >= 1; i--) {
    const hit = state.byId.get(segs.slice(0, i).join('/'));
    if (!hit) continue;
    if (i === segs.length) return { repo: hit, rest: [] };
    if (segs[i] === '-') return { repo: hit, rest: segs.slice(i + 1) };
  }
  return null;
}

/** Handles a request (after security check). */
export async function handleRequest(state: AppState, req: Request): Promise<Response> {
  const sec = checkRequest(req, state.config.port);
  if (!sec.ok) return sec.response;
  const url = new URL(req.url);
  const segs = segmentsOf(url);
  const ctx: ReqCtx = { state, req, url, segs };
  try {
    if (segs[0] === '_') {
      const handler = underscoreHandlers.get(segs[1] ?? '');
      if (handler) return await handler(ctx);
    }
    if (segs.length === 0) return htmlResponse(await homePage(state, url.searchParams));
    const found = resolveRepo(state, segs);
    if (!found) return notFound('Repository not found');
    if (found.rest.length === 0) return await defaultTreeRedirect(found.repo);
    const view = found.rest[0];
    const handler = repoViewHandlers.get(view);
    if (!handler) return notFound(`Unknown view: ${view}`);
    return await handler({ ...ctx, repo: found.repo, afterView: found.rest.slice(1) });
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Internal error';
    // Never leak credentials: redact.
    const safe = msg.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, '$1***@');
    return errorPage('500 Internal error', safe, 500);
  }
}
