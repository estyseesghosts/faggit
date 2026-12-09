/** Path parsing, repo-id/ref/path resolution, dispatch. */
import type { AppState, Repo } from '../context';
import { htmlResponse, jsonResponse, rawResponse, notFound, errorPage, redirect, streamResponse } from './respond';
import { checkRequest, withSecurity, HTML_CSP, RAW_CSP } from './security';
import { discover } from '../git/discover';
import { homePage } from '../render/pages/home';
import { treePage, blobPage, blamePage, encPath } from '../render/pages/repo';
import { commitsPage, commitPage, comparePage } from '../render/pages/commits';
import { branchesPage, tagsPage, tagDetailPage } from '../render/pages/branchesTags';
import { statusPage, stashesPage, stashDetailPage, worktreesPage, nestedPage, reflogPage, aboutPage } from '../render/pages/localPages';
import { insightsPage, languagesPage, contributorsPage, activityPage, codeFrequencyFragment } from '../render/pages/insights';
import { repoSearchPage, globalSearchPage } from '../render/pages/search';
import { lastCommitsFragment, treeFragment, containedFragment, linesFragment, filesJson, loadDiffFragment } from '../render/pages/fragments';
import { listBranches, listTags, listRemotesRefs, verifyCommit, verifyObject, defaultBranch, splitRefPath, headInfo } from '../git/refs';
import { runGit, runGitStream } from '../git/exec';
import { targetOf, escapeRepoId } from '../git/repo';
import { readBlobAt, readBlobByOid, blobOidAt, parseLfsPointer, lfsObjectPath, rawContentType, isBinary } from '../git/blob';
import { validateWorktreePath, readWorktreeFile } from '../fs/worktree';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { getStatus } from '../git/status';

/** Static assets served from state. */
function staticResponse(state: AppState, name: string, req: Request): Response {
  const map: Record<string, { body: string; type: string }> = {
    'app.js': { body: state.appJs, type: 'application/javascript; charset=utf-8' },
    'hljs.js': { body: state.hljsJs, type: 'application/javascript; charset=utf-8' },
    'app.css': { body: state.appCss, type: 'text/css; charset=utf-8' },
    'hljs.css': { body: state.hljsCss, type: 'text/css; charset=utf-8' },
    'icons.svg': { body: state.iconsSvg, type: 'image/svg+xml' },
  };
  const hit = map[name];
  if (!hit) return notFound('Static asset not found');
  const etag = `"${state.staticHash}-${name}"`;
  if (req.headers.get('if-none-match') === etag) return new Response(null, { status: 304, headers: { ETag: etag } });
  return withSecurity(new Response(hit.body, { headers: { 'Content-Type': hit.type, ETag: etag, 'Cache-Control': 'public, max-age=3600' } }), HTML_CSP);
}

/** Candidate ref names for a repo (cached via fingerprint in caller? computed fresh, small). */
async function candidateRefs(repo: Repo): Promise<string[]> {
  const [b, t, r] = await Promise.all([listBranches(repo), listTags(repo), listRemotesRefs(repo)]);
  const names = new Set<string>();
  names.add('HEAD');
  for (const x of [...b, ...t, ...r]) { names.add(x.short); names.add(x.fullRef); }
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
    const sha = await verifyCommit(repo, split.ref);
    return { ref: split.ref, path: split.rest.join('/'), sha };
  }
  // Try longest prefix verifying as commit (sha or expression).
  for (let n = segments.length; n >= 1; n--) {
    const cand = segments.slice(0, n).join('/');
    const sha = await verifyCommit(repo, cand);
    if (sha) return { ref: cand, path: segments.slice(n).join('/'), sha };
  }
  return null;
}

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

/** Raw file bytes for a repo ref/path (streamed via exec for committed, disk for worktree). */
async function rawBytes(state: AppState, repo: Repo, ref: string, relPath: string): Promise<{ kind: 'bytes'; bytes: Uint8Array; etag: string } | { kind: 'stream'; stream: ReadableStream<Uint8Array>; etag: string } | { kind: 'error'; status: number; message: string }> {
  if (ref === ':worktree') {
    if (!repo.worktreePath) return { kind: 'error', status: 404, message: 'Bare repository' };
    const chk = await validateWorktreePath(repo, relPath);
    if (!chk.ok) return { kind: 'error', status: chk.status, message: chk.message };
    const st = await lstat(chk.absPath).catch(() => null);
    if (!st || !st.isFile()) return { kind: 'error', status: 404, message: 'Not a regular file' };
    const etag = `"${st.size}-${Math.floor(st.mtimeMs)}"`;
    // Stream from disk via Bun.file stream.
    const file = Bun.file(chk.absPath);
    return { kind: 'stream', stream: file.stream(), etag };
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
  void state;
  return { kind: 'stream', stream: runGitStream(targetOf(repo), ['cat-file', '-p', oid]), etag: `"${oid}"` };
}

/** Handles a request (after security check in handleRequest). */
export async function handleRequest(state: AppState, req: Request): Promise<Response> {
  const sec = checkRequest(req);
  if (!sec.ok) return sec.response;
  const url = new URL(req.url);
  const segs = segmentsOf(url);
  try {
    // Static
    if (segs[0] === '_' && segs[1] === 'static') {
      const resp = staticResponse(state, segs[2] ?? '', req);
      return req.method === 'HEAD' ? new Response(null, { status: resp.status, headers: resp.headers }) : resp;
    }
    // Rescan
    if (segs[0] === '_' && segs[1] === 'rescan') {
      await discover(state);
      // Object caches keyed by sha remain valid (spec default: do not clear).
      return redirect(url.searchParams.get('back') ?? '/');
    }
    // Repo by abs path (dash segment workaround)
    if (segs[0] === '_' && segs[1] === 'repo') {
      const p = url.searchParams.get('path');
      if (!p) return notFound('Missing path');
      const repo = state.repos.find((r) => r.worktreePath === p || r.gitDir === p);
      if (!repo) return notFound('Repository not found for path');
      return redirect(`/${escapeRepoId(repo.id)}`);
    }
    // Global search / activity
    if (segs[0] === '_' && segs[1] === 'search') {
      const q = url.searchParams.get('q') ?? '';
      const code = url.searchParams.get('code') === '1';
      if (code && q) {
        // Streamed global code search: chunked HTML fragments per repo.
        const encoder = new TextEncoder();
        let started = false;
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            const emit = (s: string): void => { controller.enqueue(encoder.encode(s)); };
            emit(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Search · gitshelf</title><link rel="stylesheet" href="/_/static/app.css"></head><body><main class="container"><h1>Code search: ${q.replace(/</g, '&lt;')}</h1>`);
            started = true;
            const { runGrep } = await import('../git/grep');
            const { headInfo: hi } = await import('../git/refs');
            const { escapeRepoId: eri } = await import('../git/repo');
            const t0 = Date.now();
            let total = 0;
            for (const repo of state.repos) {
              if (Date.now() - t0 > 15000 || total >= 2000) break;
              const head = await hi(repo);
              const ref = head.branch ?? 'HEAD';
              const res = await runGrep(repo, { query: q, ref }).catch(() => ({ matches: [], truncated: false }));
              if (res.matches.length) {
                total += res.matches.length;
                const byFile = new Map<string, typeof res.matches>();
                for (const m of res.matches) { const l = byFile.get(m.path) ?? []; l.push(m); byFile.set(m.path, l); }
                let chunk = `<section class="box"><h3><a href="/${eri(repo.id)}">${eri(repo.id)}</a></h3>`;
                for (const [file, ms] of [...byFile.entries()].slice(0, 20)) {
                  chunk += `<div><a href="/${eri(repo.id)}/-/blob/${encodeURIComponent(ref)}/${file.split('/').map(encodeURIComponent).join('/')}">${file.replace(/</g, '&lt;')}</a>`;
                  for (const m of ms.slice(0, 5)) chunk += `<div class="searchline"><code>${m.line}</code> ${m.text.trim().replace(/</g, '&lt;')}</div>`;
                  chunk += `</div>`;
                }
                chunk += `</section>`;
                emit(chunk);
              }
            }
            emit(`<p><a href="/_/search?q=${encodeURIComponent(q)}">Repository results</a></p></main></body></html>`);
            controller.close();
            void started;
          },
        });
        return streamResponse(stream, 'text/html; charset=utf-8');
      }
      const body = await globalSearchPage(state, url.searchParams);
      return htmlResponse(body);
    }
    if (segs[0] === '_' && segs[1] === 'activity') {
      const { globalActivityPage } = await import('../render/pages/insights');
      return htmlResponse(await globalActivityPage(state, url.searchParams));
    }
    // Fragments
    if (segs[0] === '_' && segs[1] === 'frag') {
      const fragName = segs[2] ?? '';
      const repoId = url.searchParams.get('repo') ?? '';
      const repo = state.byId.get(repoId);
      if (!repo && fragName !== 'codefreq') {
        // codefreq also needs repo; all frags need repo.
      }
      if (!repo) return notFound('Repository not found for fragment');
      const ref = url.searchParams.get('ref') ?? '';
      const path = url.searchParams.get('path') ?? '';
      if (fragName === 'lastcommits') {
        const body = await lastCommitsFragment(repo, ref, path);
        return withSecurity(new Response(body, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }), HTML_CSP);
      }
      if (fragName === 'tree') {
        const body = await treeFragment(state, repo, ref === ':worktree' ? ':worktree' : ref, path);
        return withSecurity(new Response(body, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }), HTML_CSP);
      }
      if (fragName === 'contained') {
        const sha = url.searchParams.get('sha') ?? '';
        const body = await containedFragment(repo, sha);
        return withSecurity(new Response(body, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }), HTML_CSP);
      }
      if (fragName === 'lines') {
        const blob = url.searchParams.get('blob') ?? '';
        const from = Number(url.searchParams.get('from') ?? '1');
        const to = Number(url.searchParams.get('to') ?? '1');
        const body = await linesFragment(repo, blob, from, to);
        return withSecurity(new Response(body, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }), HTML_CSP);
      }
      if (fragName === 'files') {
        const body = await filesJson(repo, ref);
        return jsonResponse(JSON.parse(body) as unknown, req);
      }
      if (fragName === 'codefreq') {
        const body = await codeFrequencyFragment(repo, ref);
        return withSecurity(new Response(body, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }), HTML_CSP);
      }
      if (fragName === 'diff-file') {
        const sha = url.searchParams.get('sha') ?? '';
        const body = await loadDiffFragment(state, repo, sha, path);
        return withSecurity(new Response(body, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }), HTML_CSP);
      }
      return notFound('Unknown fragment');
    }
    // Home
    if (segs.length === 0) {
      return htmlResponse(await homePage(state, url.searchParams));
    }
    // Repo resolution: longest prefix before "/-/" marker.
    const dashIdx = segs.indexOf('-');
    let repo: Repo | undefined;
    let rest: string[] = [];
    if (dashIdx >= 0) {
      const repoId = segs.slice(0, dashIdx).join('/');
      repo = state.byId.get(repoId);
      rest = segs.slice(dashIdx + 1);
    } else {
      // Whole path is repo id (repo home).
      const repoId = segs.join('/');
      repo = state.byId.get(repoId);
      if (repo) {
        const def = await defaultBranch(repo);
        const target = def ? `/${escapeRepoId(repo.id)}/-/tree/${def.split('/').map(encodeURIComponent).join('/')}/` : `/${escapeRepoId(repo.id)}/-/status`;
        // For bare with no default, tree with HEAD may still render empty state; use tree/HEAD.
        const fallback = `/${escapeRepoId(repo.id)}/-/tree/HEAD/`;
        return redirect(def ? target : fallback);
      }
    }
    if (!repo) return notFound('Repository not found');
    if (rest.length === 0) {
      const def = await defaultBranch(repo);
      return redirect(def ? `/${escapeRepoId(repo.id)}/-/tree/${def.split('/').map(encodeURIComponent).join('/')}/` : `/${escapeRepoId(repo.id)}/-/tree/HEAD/`);
    }
    const view = rest[0];
    const afterView = rest.slice(1);
    // Archive: /-/archive/<ref>.tar.gz|.zip ; also tag .tar.gz handled same.
    if (view === 'archive') {
      const spec = afterView.join('/');
      const isZip = spec.endsWith('.zip');
      const refPart = spec.replace(/\.(tar\.gz|zip)$/, '');
      // refPart may be like "main" or tag name; verify.
      const sha = await verifyCommit(repo, refPart).catch(() => null);
      if (!sha) return notFound('Archive ref not found');
      const format = isZip ? 'zip' : 'tar.gz';
      const stream = runGitStream(targetOf(repo), ['archive', `--format=${isZip ? 'zip' : 'tar'}` , refPart], 60000);
      // Note: tar.gz would need compression; serve tar with gzip content-type only for tar.gz via streaming is wrong. Use tar for .tar.gz name but gzip via TransformStream? Simpler: serve tar bytes with .tar.gz filename is misleading. Instead request archive format tar and gzip compress stream.
      if (!isZip) {
        const gz = new CompressionStream('gzip');
        // CompressionStream's typed writable differs nominally from Uint8Array streams; runtime-compatible.
        const combined = stream.pipeThrough(gz as unknown as ReadableWritablePair<Uint8Array, Uint8Array>);
        return rawResponse(combined, 'application/gzip', { download: true, filename: `${repo.name}-${refPart}.tar.gz` });
      }
      return rawResponse(stream, 'application/zip', { download: true, filename: `${repo.name}-${refPart}.zip` });
    }
    switch (view) {
      case 'tree': {
        const resolved = await resolveRefPath(repo, afterView);
        if (!resolved) return notFound('Ref not found');
        if (resolved.ref === ':worktree') { const bad = badWorktreePath(resolved.path); if (bad) return bad; }
        // If path resolves to a file, redirect to blob (common when ref is sha and path is file: resolveRefPath longest ref ensures path is file path).
        if (resolved.path && resolved.ref !== ':worktree') {
          const entry = await (await import('../git/tree')).treeEntryAt(repo, resolved.ref, resolved.path).catch(() => null);
          if (entry && entry.type !== 'dir' && entry.type !== 'submodule') {
            return redirect(`/${escapeRepoId(repo.id)}/-/blob/${resolved.ref.split('/').map(encodeURIComponent).join('/')}/${encPath(resolved.path)}`);
          }
        } else if (resolved.path && resolved.ref === ':worktree' && repo.worktreePath) {
          try {
            const st = await lstat(join(repo.worktreePath, resolved.path));
            if (st.isFile()) return redirect(`/${escapeRepoId(repo.id)}/-/blob/%3Aworktree/${encPath(resolved.path)}`);
          } catch { /* deleted file: tree listing still lists it via ls-files */ }
        }
        return htmlResponse(await treePage(state, repo, resolved.ref, resolved.path, url.searchParams));
      }
      case 'blob': {
        const resolved = await resolveRefPath(repo, afterView);
        if (!resolved) return notFound('Ref not found');
        if (resolved.ref === ':worktree') { const bad = badWorktreePath(resolved.path); if (bad) return bad; }
        return htmlResponse(await blobPage(state, repo, resolved.ref, resolved.path, url.searchParams));
      }
      case 'raw': {
        const resolved = await resolveRefPath(repo, afterView);
        if (!resolved) return notFound('Ref not found');
        const res = await rawBytes(state, repo, resolved.ref, resolved.path);
        if (res.kind === 'error') return errorPage('Not found', res.message, res.status);
        const isShaRef = /^[0-9a-f]{40}$/.test(resolved.ref) || (resolved.sha !== null && resolved.ref === resolved.sha);
        const cacheControl = isShaRef ? 'public, max-age=31536000, immutable' : 'no-cache';
        const filename = resolved.path.split('/').pop() ?? 'file';
        const download = url.searchParams.get('download') === '1';
        if (res.kind === 'bytes') {
          return rawResponse(res.bytes, rawContentType(resolved.path), { etag: res.etag, cacheControl, download, filename });
        }
        return rawResponse(res.stream, rawContentType(resolved.path), { etag: res.etag, cacheControl, download, filename });
      }
      case 'blame': {
        const resolved = await resolveRefPath(repo, afterView);
        if (!resolved) return notFound('Ref not found');
        if (resolved.ref === ':worktree') { const bad = badWorktreePath(resolved.path); if (bad) return bad; }
        return htmlResponse(await blamePage(state, repo, resolved.ref, resolved.path, url.searchParams));
      }
      case 'commits': {
        // commits/<ref>/<path?> ; ref may be single name or sha; also empty -> default.
        let ref = afterView[0] ?? '';
        let relPath = '';
        if (!ref || ref === ':worktree') {
          const def = await defaultBranch(repo);
          ref = def ?? 'HEAD';
          relPath = afterView.slice(ref === ':worktree' ? 1 : 0).join('/');
        } else {
          const resolved = await resolveRefPath(repo, afterView);
          if (resolved) { ref = resolved.ref; relPath = resolved.path; }
          else relPath = afterView.slice(1).join('/');
        }
        if (ref === ':worktree') return redirect(`/${escapeRepoId(repo.id)}/-/status`);
        return htmlResponse(await commitsPage(state, repo, ref, relPath, url.searchParams));
      }
      case 'graph': {
        const p = new URLSearchParams(url.searchParams); p.set('graph', '1');
        const refSeg = afterView.join('/');
        return redirect(`/${escapeRepoId(repo.id)}/-/commits/${refSeg.split('/').map(encodeURIComponent).join('/')}?graph=1`);
      }
      case 'commit': {
        const spec = afterView.join('/');
        if (spec.endsWith('.patch') || spec.endsWith('.diff')) {
          const shaPart = spec.replace(/\.(patch|diff)$/, '');
          const sha = await verifyCommit(repo, shaPart);
          if (!sha) return notFound('Commit not found');
          if (spec.endsWith('.patch')) {
            const r = await runGit(targetOf(repo), ['format-patch', '--stdout', '-1', sha], { maxBytes: 64 * 1024 * 1024 });
            if (!r.ok) return errorPage('Error', 'Could not generate patch', 500);
            return rawResponse(r.stdout, 'text/plain; charset=utf-8', { etag: `"${sha}.patch"`, filename: `${sha.slice(0, 7)}.patch`, download: true });
          }
          const r = await runGit(targetOf(repo), ['diff-tree', '-p', sha], { maxBytes: 64 * 1024 * 1024 });
          if (!r.ok) return errorPage('Error', 'Could not generate diff', 500);
          return rawResponse(r.stdout, 'text/plain; charset=utf-8', { etag: `"${sha}.diff"`, filename: `${sha.slice(0, 7)}.diff`, download: true });
        }
        return htmlResponse(await commitPage(state, repo, spec, url.searchParams));
      }
      case 'compare': {
        // Compare spec may contain "..." or ".." within a single segment or across segments (branch names with slashes make this ambiguous; join then split on ...).
        const spec = afterView.length ? afterView.join('/') : null;
        // If spec was percent-encoded "..." stays. Handle no-args picker.
        if (!spec && !url.searchParams.get('base') && !url.searchParams.get('head')) {
          return htmlResponse(await comparePage(state, repo, null, url.searchParams));
        }
        // Reconstruct: if segments contain "..." inside, joining with / then splitting works unless branch contains / adjacent... acceptable.
        return htmlResponse(await comparePage(state, repo, spec, url.searchParams));
      }
      case 'branches':
        return htmlResponse(await branchesPage(state, repo, url.searchParams));
      case 'tags': {
        if (afterView.length === 0) return htmlResponse(await tagsPage(state, repo, url.searchParams));
        const name = afterView.join('/');
        // Tag name may end .tar.gz/.zip -> archive already handled only under archive view; tags/<name>.tar.gz links in tags page use archive view, fine.
        return htmlResponse(await tagDetailPage(state, repo, name));
      }
      case 'stashes':
        return htmlResponse(await stashesPage(state, repo, url.searchParams));
      case 'stash': {
        const n = Number(afterView[0] ?? '0');
        return htmlResponse(await stashDetailPage(state, repo, Number.isFinite(n) ? n : 0));
      }
      case 'worktrees':
        return htmlResponse(await worktreesPage(state, repo));
      case 'nested':
        return htmlResponse(await nestedPage(state, repo));
      case 'reflog':
        return htmlResponse(await reflogPage(state, repo, url.searchParams));
      case 'status':
        return htmlResponse(await statusPage(state, repo, url.searchParams));
      case 'about':
        return htmlResponse(await aboutPage(state, repo));
      case 'search':
        return htmlResponse(await repoSearchPage(state, repo, url.searchParams));
      case 'insights': {
        const sub = afterView[0] ?? '';
        if (sub === 'languages') return htmlResponse(await languagesPage(state, repo, url.searchParams.get('ref')));
        if (sub === 'contributors') return htmlResponse(await contributorsPage(state, repo, url.searchParams.get('ref')));
        if (sub === 'activity') return htmlResponse(await activityPage(state, repo, url.searchParams.get('ref')));
        if (sub === 'code-frequency') {
          const ref = url.searchParams.get('ref') ?? (await defaultBranch(repo)) ?? 'HEAD';
          const body = await codeFrequencyFragment(repo, ref);
          return htmlResponse(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Code frequency</title><link rel="stylesheet" href="/_/static/app.css"></head><body><main class="container"><h1>Code frequency</h1>${body}<p><a href="/${escapeRepoId(repo.id)}/-/insights">Insights</a></p></main></body></html>`);
        }
        // insights/<ref> form
        const refParam = afterView.length ? afterView.join('/') : url.searchParams.get('ref');
        return htmlResponse(await insightsPage(state, repo, refParam));
      }
      default:
        return notFound(`Unknown view: ${view}`);
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'Internal error';
    // Never leak credentials: redact.
    const safe = msg.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, '$1***@');
    return errorPage('500 Internal error', safe, 500);
  }
}

void getStatus; void verifyObject;
