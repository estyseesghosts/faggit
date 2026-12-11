/** Shared components: PathBar, copy, badges, tabs, ref selector, graph, sparkline. */
import { isJjRepo, type Repo } from '../../context';
import { html, raw, icon, escapeHtml, encodePath, safeUrl, type Html } from '../html';
import { shortenHome, escapeRepoId } from '../../git/repo';
import { timeEl, shortSha } from '../time';
import type { CommitInfo } from '../../git/log';
import { computeLanes } from '../../git/log';
import type { RemoteInfo } from '../../git/remotes';
import type { JjCommitMeta } from '../../jj/meta';

/** Button copying `text` to the clipboard; `data-copy` carries the full text. */
export function copyButton(text: string, label = 'Copy'): Html {
  return html`<button type="button" class="copybtn" data-copy="${text}" title="Copy">
${icon('copy')} ${label}</button>`;
}

/** One labelled entry in the PathBar strip (on-disk path or plain text). */
export interface PathItem {
  label: string; path?: string; text?: string; badge?: string; badgeHref?: string;
}

/** PathBar strip (§8.1). */
export function pathBar(items: PathItem[]): Html {
  return html`<div class="pathbar" role="region" aria-label="On-disk paths">${items.map((it) => {
    const display = it.path ? shortenHome(it.path) : (it.text ?? '');
    const copyText = it.path ?? it.text ?? '';
    const badge = it.badge && it.badge !== display
      ? html` <a class="badge diskstate" href="${safeUrl(it.badgeHref ?? '#')}">${it.badge}</a>`
      : '';
    return html`<span class="pathitem"><span class="pathlabel">${it.label}:</span>
<code class="pathtext" title="${copyText}">${display}</code>
${copyButton(copyText, '')}${badge}</span>`;
  })}</div>`;
}

/** Deterministic identicon avatar (5x5 grid from email hash). */
export function avatar(email: string, name: string, size = 20): Html {
  let h = 2166136261;
  const s = email || name || '?';
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  const hue = h % 360;
  let rects = '';
  for (let y = 0; y < 5; y++) {
    for (let x = 0; x < 3; x++) {
      const bit = (h >> ((y * 3 + x) % 30)) & 1;
      if (bit) {
        rects += `<rect x="${x * 2}" y="${y * 2}" width="2" height="2"/>`;
        if (x !== 2) rects += `<rect x="${8 - x * 2}" y="${y * 2}" width="2" height="2"/>`;
      }
    }
  }
  return raw(`<svg class="avatar" width="${size}" height="${size}" viewBox="0 0 10 10"
role="img" aria-label="${escapeHtml(name)}">
<title>${escapeHtml(name)} &lt;${escapeHtml(email)}&gt;</title>
<g fill="hsl(${hue} 55% 45%)">${rects}</g></svg>`);
}

/** Remote badge. */
export function remoteBadge(r: RemoteInfo): Html {
  const label = r.parsed ? `${r.webType ?? 'remote'} · ${r.parsed.path}` : r.name;
  const title = r.redactedFetch;
  if (r.webBase) {
    return html`<a class="badge remote" href="${safeUrl(r.webBase)}" title="${title}">
${icon('remote')} ${label}</a>`;
  }
  return html`<span class="badge remote" title="${title}">${icon('remote')} ${label}</span>`;
}

/** Remote badges for a row (max 2 + "+N"). */
export function remoteBadges(remotes: RemoteInfo[]): Html {
  if (remotes.length === 0) return html`<span class="muted">local only</span>`;
  const shown = remotes.slice(0, 2).map((r) => remoteBadge(r));
  const extra = remotes.length > 2 ? html` <span class="badge">+${remotes.length - 2}</span>` : '';
  return html`${shown}${extra}`;
}

/** jj badges for a repo header: `jj` plus `colocated` when colocated. */
export function jjBadges(repo: Repo): Html {
  if (!isJjRepo(repo) || !repo.jj) return html``;
  return repo.jj.colocated
    ? html`<span class="badge kind">jj</span> <span class="badge">colocated</span>`
    : html`<span class="badge kind">jj</span>`;
}

/** jj badges for one commit: change id, bookmarks, and state flags. */
export function jjCommitBadges(meta: JjCommitMeta): Html {
  const parts: Array<Html> = [
    html`<span class="badge jjchange" title="Change ID">${meta.changeId}</span>`,
  ];
  for (const name of meta.bookmarks) {
    parts.push(html` <span class="badge refchip">${icon('branch')} ${name}</span>`);
  }
  if (meta.workingCopy) parts.push(html` <span class="badge">@</span>`);
  if (meta.conflicted) parts.push(html` <span class="badge">conflict</span>`);
  if (meta.empty) parts.push(html` <span class="badge">empty</span>`);
  if (meta.immutable) parts.push(html` <span class="badge">immutable</span>`);
  if (meta.divergent) parts.push(html` <span class="badge">divergent</span>`);
  return html`${parts}`;
}

/** Repo kind badges. */
export function kindBadges(repo: Repo, extras: string[] = []): Html {
  const badges: string[] = [];
  if (repo.isBare) badges.push('bare');
  if (repo.kind === 'worktree') badges.push('worktree');
  if (repo.kind === 'submodule') badges.push('submodule');
  if (repo.relation === 'nested') badges.push('nested');
  for (const e of extras) badges.push(e);
  return html`${badges.map((b) => html`<span class="badge kind">${b}</span>`)}`;
}

/** Signature badge from %G? code (skip N). */
export function signatureBadge(code: string): Html {
  if (!code || code === 'N' || code === '-') return html``;
  const labels: Record<string, string> = {
    G: 'Signed · verified', B: 'Bad signature', U: 'Untrusted signature',
    X: 'Expired signature', Y: 'Expired key signature', R: 'Revoked key',
    E: 'Signature check failed',
  };
  return html`<span class="badge sig sig-${code.toLowerCase()}" title="${labels[code] ?? code}">
${icon('shield')} ${labels[code] ?? code}</span>`;
}

/** Entity counts shown as pills on the repo tab bar. */
export interface TabCounts {
  branches: number; tags: number; stashes: number; worktrees: number;
  nested: number; commits?: number;
  bookmarks?: number; workspaces?: number; operations?: number;
}

/** Repo tab bar. */
export function repoTabs(repo: Repo, active: string, counts: TabCounts, refForCode: string): Html {
  const base = `/${escapeRepoId(repo.id)}`;
  const tab = (key: string, label: string, href: string, count?: number): Html =>
    html`<a class="tab ${active === key ? 'active' : ''}"
href="${href}">${label}${count !== undefined && count > 0 ? html` <span class="pill">${count}</span>` : ''}</a>`;
  if (isJjRepo(repo)) {
    const primary: Array<Html> = [
      tab('code', 'Code', `${base}/-/tree/${encodeRef(refForCode)}/`),
      tab('commits', 'Commits', `${base}/-/commits/${encodeRef(refForCode)}`),
      tab('bookmarks', 'Bookmarks', `${base}/-/bookmarks`, counts.bookmarks),
      tab('tags', 'Tags', `${base}/-/tags`, counts.tags),
      tab('insights', 'Insights', `${base}/-/insights`),
    ];
    const secondary: Array<Html> = [
      tab('status', 'Status', `${base}/-/status`),
      tab('operations', 'Operations', `${base}/-/operations`, counts.operations),
      tab('workspaces', 'Workspaces', `${base}/-/workspaces`, counts.workspaces),
    ];
    if (counts.nested > 0) {
      secondary.push(tab('nested', 'Nested', `${base}/-/nested`, counts.nested));
    }
    secondary.push(tab('search', 'Search', `${base}/-/search`));
    secondary.push(tab('about', 'About', `${base}/-/about`));
    return html`<nav class="tabs" aria-label="Repository"><span class="tabgroup">${primary}</span>
<span class="tabgroup tabgroup-secondary">${secondary}</span></nav>`;
  }
  // Primary tabs (the SPEC §1 views) left; local-state/utility tabs right-aligned as one group.
  const primary: Array<Html> = [
    tab('code', 'Code', `${base}/-/tree/${encodeRef(refForCode)}/`),
    tab('commits', 'Commits', `${base}/-/commits/${encodeRef(refForCode)}`),
    tab('branches', 'Branches', `${base}/-/branches`, counts.branches),
    tab('tags', 'Tags', `${base}/-/tags`, counts.tags),
    tab('insights', 'Insights', `${base}/-/insights`),
  ];
  const secondary: Array<Html> = [
    tab('status', 'Status', `${base}/-/status`),
    tab('stashes', 'Stashes', `${base}/-/stashes`, counts.stashes),
  ];
  if (counts.worktrees > 0) {
    secondary.push(tab('worktrees', 'Worktrees', `${base}/-/worktrees`, counts.worktrees));
  }
  if (counts.nested > 0) {
    secondary.push(tab('nested', 'Nested', `${base}/-/nested`, counts.nested));
  }
  secondary.push(tab('reflog', 'Reflog', `${base}/-/reflog`));
  secondary.push(tab('search', 'Search', `${base}/-/search`));
  secondary.push(tab('about', 'About', `${base}/-/about`));
  return html`<nav class="tabs" aria-label="Repository"><span class="tabgroup">${primary}</span>
<span class="tabgroup tabgroup-secondary">${secondary}</span></nav>`;
}

/**
 * Encodes a ref for URL path segments, keeping slashes. The `:worktree`
 * pseudo-ref encodes to `%3Aworktree` like any other segment.
 */
export function encodeRef(ref: string): string {
  return encodePath(ref);
}

/** Repo header (breadcrumb + badges + remotes). */
export function repoHeader(repo: Repo, remotes: RemoteInfo[], extraBadges: string[] = []): Html {
  // Breadcrumb of repo id segments linking to filtered home.
  const segs = repo.id.split('/');
  const crumbs: Array<Html> = [];
  segs.forEach((seg, i) => {
    const prefix = segs.slice(0, i + 1).join('/');
    const href = i === segs.length - 1
      ? `/${escapeRepoId(repo.id)}`
      : `/?q=${encodeURIComponent(prefix)}`;
    const inner = i === segs.length - 1 ? html`<strong>${seg}</strong>` : seg;
    crumbs.push(html`<a href="${href}">${inner}</a>`);
    if (i < segs.length - 1) crumbs.push(raw('<span class="crumbsep">/</span>'));
  });
  return html`<div class="repohead">
<div class="repohead-main"><span class="crumbs">${crumbs}</span>
${kindBadges(repo, extraBadges)} ${jjBadges(repo)} ${remoteBadges(remotes)}</div>
</div>`;
}

/** RefSelector (server-rendered details list enhanced by JS). */
export function refSelector(
  repoId: string, current: string, refs: string[],
  extraRefs: Array<{ label: string; value: string }> = [], view = 'tree',
): Html {
  const base = `/${escapeRepoId(repoId)}`;
  const label = current === ':worktree' ? 'Working tree' : current;
  const item = (value: string, text: string): Html =>
    html`<a class="refitem ${value === current ? 'current' : ''}"
href="${base}/-/${view}/${encodeRef(value)}">${text}</a>`;
  return html`<details class="refselector">
<summary class="btn">${icon('branch')} ${label} ${icon('chevron-down')}</summary>
<div class="refmenu">
<input type="search" class="reffilter" placeholder="Filter refs…" data-ref-filter
aria-label="Filter refs">
<div class="reflist">
${extraRefs.map((e) => item(e.value, e.label))}
${refs.map((r) => item(r, r))}
</div>
</div>
</details>`;
}

/** Breadcrumbs for tree/blob paths. */
export function breadcrumbs(repoId: string, view: string, ref: string, path: string): Html {
  const base = `/${escapeRepoId(repoId)}`;
  const parts = path ? path.split('/') : [];
  const crumbs: Array<Html> = [
    html`<a href="${base}/-/${view}/${encodeRef(ref)}/">${repoId.split('/').pop()}</a>`,
  ];
  let acc = '';
  parts.forEach((seg, i) => {
    acc = acc ? `${acc}/${seg}` : seg;
    const isLast = i === parts.length - 1;
    crumbs.push(raw('<span class="crumbsep">/</span>'));
    if (isLast && view === 'blob') crumbs.push(html`<strong>${seg}</strong>`);
    else crumbs.push(html`<a href="${base}/-/tree/${encodeRef(ref)}/${encodePath(acc)}">
${seg}</a>`);
  });
  return html`<nav class="breadcrumbs" aria-label="Path">${crumbs}</nav>`;
}

/**
 * One commit in a list: subject with ref/signature badges, then the
 * author line (with the committer named alongside their own avatar when
 * the committer differs from the author), commit date, and sha actions.
 */
export function commitRow(
  repo: Repo, c: CommitInfo,
  opts: { graphLane?: number; graphMaxLane?: number; jjMeta?: JjCommitMeta } = {},
): Html {
  const base = `/${escapeRepoId(repo.id)}`;
  const chips: Array<Html> = [];
  if (c.decorations) {
    for (const d of c.decorations.split(',').map((s) => s.trim()).filter(Boolean)) {
      const clean = d.replace(/^(HEAD -> |tag: |origin\/)/, '').trim();
      if (d.startsWith('HEAD')) chips.push(html`<span class="badge refhead">HEAD</span>`);
      else {
        const chipIcon = d.includes(':') || d.startsWith('tag:') ? 'tag' : 'branch';
        chips.push(html`<span class="badge refchip">${icon(chipIcon)} ${clean}</span>`);
      }
    }
  }
  const committerAvatar = avatar(c.committerEmail, c.committerName, 14);
  const committedBy = c.committerEmail !== c.authorEmail
    ? html` <span class="muted">committed by ${committerAvatar} ${c.committerName}</span>`
    : '';
  const mergeBadge = c.parents.length > 1
    ? html` <span class="badge">merge · ${c.parents.length} parents</span>`
    : '';
  return html`<div class="commitrow">
${opts.graphLane !== undefined
  ? html`<span class="graphlane" data-lane="${opts.graphLane}"></span>`
  : ''}
${avatar(c.authorEmail, c.authorName, 20)}
<div class="commitmeta">
<div class="commitsubject"><a href="${base}/-/commit/${c.sha}">${c.subject}</a>
${signatureBadge(c.signature)}${mergeBadge} ${chips}${opts.jjMeta ? html` ${jjCommitBadges(opts.jjMeta)}` : ''}</div>
<div class="muted small">${c.authorName}${committedBy} · ${timeEl(c.committerDate)}</div>
${c.body && c.body.trim() !== c.subject ? html`<details class="commitbody"><summary>…</summary>
<pre>${c.body.trim()}</pre></details>` : ''}
</div>
<code class="sha">${shortSha(c.sha)}</code>
${copyButton(c.sha, '')}
<a class="btn small" href="${base}/-/tree/${c.sha}/"
title="Browse files at this commit">&lt;&gt;</a>
</div>`;
}

/** Commit group heading. */
export function commitGroup(dateLabel: string, rows: Array<Html>): Html {
  return html`<section class="commitgroup"><h3>Commits on ${dateLabel}</h3>
<div>${rows}</div></section>`;
}

/** SVG commit graph for a page of commits. */
export function graphSvg(commits: CommitInfo[]): Html {
  const data = computeLanes(commits);
  const palette = ['var(--graph-1)','var(--graph-2)','var(--graph-3)','var(--graph-4)','var(--graph-5)','var(--graph-6)','var(--graph-7)','var(--graph-8)'];
  const laneW = 12; const rowH = 20;
  const width = Math.max(1, data.maxLane + 1) * laneW;
  const height = commits.length * rowH;
  let paths = '';
  const seen = new Set<string>();
  for (const e of data.edges) {
    const key = `${e.fromSha}:${e.toSha}:${e.toLane}`;
    if (seen.has(key)) continue;
    seen.add(key);
    paths += `<path d="M ${e.fromLane * laneW + 6} 10 L ${e.toLane * laneW + 6} ${rowH + 10}"
stroke="${palette[e.toLane % palette.length]}" fill="none"/>`;
  }
  let circles = '';
  commits.forEach((c, idx) => {
    const lane = data.lanes.get(c.sha) ?? 0;
    circles += `<circle cx="${lane * laneW + 6}" cy="${idx * rowH + 10}" r="4"
fill="${palette[lane % palette.length]}">
<title>${escapeHtml(c.sha.slice(0, 7))} ${escapeHtml(c.subject)}</title></circle>`;
  });
  return raw(`<svg class="graph" width="${width}" height="${height}"
viewBox="0 0 ${width} ${height}" aria-hidden="true">${paths}${circles}</svg>`);
}

/** Sparkline (52-week bars). */
export function sparkline(weeks: number[], title = ''): Html {
  const max = Math.max(1, ...weeks);
  const w = 120; const h = 28; const bw = w / Math.max(1, weeks.length);
  let rects = '';
  weeks.forEach((v, i) => {
    const bh = Math.max(1, (v / max) * h);
    rects += `<rect x="${(i * bw).toFixed(1)}" y="${(h - bh).toFixed(1)}"
width="${Math.max(1, bw - 0.5).toFixed(1)}" height="${bh.toFixed(1)}">
<title>${title ? `${escapeHtml(title)}: ` : ''}${v} commits</title></rect>`;
  });
  return raw(`<svg class="sparkline" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"
aria-label="Activity sparkline"><g fill="var(--spark)">${rects}</g></svg>`);
}

interface LanguageStat {
  name: string; color: string; pct: number;
  lines?: number | null; bytes?: number; files?: number;
}

/** Hover breakdown for one language (lines when counted, plus bytes/files). */
function languageTitle(l: LanguageStat): string {
  const parts = [`${l.name} ${l.pct.toFixed(1)}%`];
  if (l.lines !== null && l.lines !== undefined) {
    parts.push(`${l.lines.toLocaleString()} line${l.lines === 1 ? '' : 's'}`);
  }
  if (l.bytes !== undefined) parts.push(`${l.bytes.toLocaleString()} bytes`);
  if (l.files !== undefined) {
    parts.push(`${l.files.toLocaleString()} file${l.files === 1 ? '' : 's'}`);
  }
  return parts.join(' · ');
}

/** Proportional language bar with a per-language legend. */
export function languageBar(langs: LanguageStat[]): Html {
  if (langs.length === 0) return html`<div class="muted">No language data</div>`;
  let x = 0;
  let rects = '';
  for (const l of langs) {
    const w = Math.max(0, l.pct);
    rects += `<rect x="${x.toFixed(2)}" y="0" width="${w.toFixed(2)}" height="10"
fill="${escapeHtml(l.color)}">
<title>${escapeHtml(languageTitle(l))}</title></rect>`;
    x += w;
  }
  const bar = raw(`<svg class="langbar-svg" width="100%" height="10" viewBox="0 0 100 10"
preserveAspectRatio="none" aria-label="Languages">${rects}</svg>`);
  const legend = langs.map((l) => raw(`<li title="${escapeHtml(languageTitle(l))}">
<svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
<circle cx="5" cy="5" r="5" fill="${escapeHtml(l.color)}"/></svg>
${escapeHtml(l.name)} <span class="muted">${l.pct.toFixed(1)}%</span></li>`));
  return html`<div class="langbar">${bar}</div><ul class="langle">${legend}</ul>`;
}

/** Notice banner; `kind` selects the modifier class (colour/icon). */
export function banner(kind: string, content: Html): Html {
  return html`<div class="banner banner-${kind}">${content}</div>`;
}

/** Newer/Older pager; a missing direction renders as a disabled button. */
export function pager(newerHref: string | null, olderHref: string | null): Html {
  const newer = newerHref
    ? html`<a class="btn" href="${safeUrl(newerHref)}">← Newer</a>`
    : html`<span class="btn disabled">← Newer</span>`;
  const older = olderHref
    ? html`<a class="btn" href="${safeUrl(olderHref)}">Older →</a>`
    : html`<span class="btn disabled">Older →</span>`;
  return html`<nav class="pager">${newer}${older}</nav>`;
}

/** Placeholder for a lazily loaded fragment; without JS it is a plain link. */
export function frag(url: string, fallbackText: string, cls = ''): Html {
  return html`<div class="frag ${cls}" data-frag="${url}">
<a href="${safeUrl(url)}">${fallbackText}</a></div>`;
}
