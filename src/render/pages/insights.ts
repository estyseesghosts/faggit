/** Insights pages + global activity. */
import type { AppState, Repo } from '../../context';
import { html, layout } from '../html';
import { repoLayout, segTabBar } from './common';
import { computeLanguages, contributors, codeFrequency } from '../../git/stats';
import type { LanguageResult, LanguageStat } from '../../git/stats';
import { defaultBranch, verifyCommit } from '../../git/refs';
import { listCommits } from '../../git/log';
import { languageBar, frag, avatar } from '../components/common';
import { fmtDate, relTime } from '../time';
import { escapeRepoId, fingerprint } from '../../git/repo';
import { approxBytes } from '../../cache';

/** Seconds in a week, for weekly bucketing. */
const WEEK_SECONDS = 7 * 86400;
/** Commits scanned for the insights activity summary. */
const INSIGHTS_ACTIVITY_LIMIT = 5000;

/** Bar/below language tables (the two % bases differ, so keep them apart). */
function languageTables(langs: LanguageResult): ReturnType<typeof html> {
  const row = (l: LanguageStat): ReturnType<typeof html> => html`<tr><td><svg width="10" height="10" viewBox="0 0 10 10"><circle cx="5" cy="5" r="5" fill="${l.color}"/></svg> ${l.name}</td><td>${l.lines !== null ? l.lines.toLocaleString() : '—'}</td><td>${l.bytes.toLocaleString()}</td><td>${l.files}</td><td>${l.pct.toFixed(1)}%</td></tr>`;
  const table = (rows: LanguageStat[], pctLabel: string): ReturnType<typeof html> => rows.length
    ? html`<table class="datatable"><thead><tr><th>Language</th><th>Lines</th><th>Bytes</th><th>Files</th><th>${pctLabel}</th></tr></thead><tbody>${rows.map((l) => row(l))}</tbody></table>`
    : html``;
  return html`<p class="muted small">Bar percentages are shares of programming/markup bytes. Data &amp; prose types are excluded from the bar and listed separately underneath.</p>
${table(langs.bar, '% of bar')}
${langs.below.length ? html`<h3>Data &amp; prose (excluded from bar)</h3>${table(langs.below, '% of tracked')}` : ''}`;
}

/** Insights sub-navigation, shown on every insights pane (segmented tab bar attached to the pane). */
function insightsTabs(base: string, active: string): ReturnType<typeof html> {
  return segTabBar([
    { key: 'overview', label: 'Overview', href: `${base}/-/insights` },
    { key: 'languages', label: 'Languages', href: `${base}/-/insights/languages` },
    { key: 'contributors', label: 'Contributors', href: `${base}/-/insights/contributors` },
    { key: 'activity', label: 'Activity', href: `${base}/-/insights/activity` },
    { key: 'code-frequency', label: 'Code frequency', href: `${base}/-/insights/code-frequency` },
  ], active, 'Insights');
}

/** Insights landing (languages + activity summary). */
export async function insightsPage(state: AppState, repo: Repo, refParam: string | null): Promise<string> {
  const base = `/${escapeRepoId(repo.id)}`;
  const def = (await defaultBranch(repo)) ?? 'HEAD';
  const ref = refParam ?? def;
  const sha = await verifyCommit(repo, ref);
  const langs = sha ? await computeLanguages(repo, sha).catch(() => ({ bar: [], below: [], totalBytes: 0, belowBytes: 0 })) : { bar: [], below: [], totalBytes: 0, belowBytes: 0 };
  const contribs = sha ? await contributors(repo, sha).catch(() => []) : [];
  // Activity: commits per week last 52 (bar svg) + punch card
  const commitsTs = sha ? await listCommits(repo, { ref, limit: INSIGHTS_ACTIVITY_LIMIT }).catch(() => []) : [];
  const now = Date.now() / 1000;
  const weeksArr = new Array<number>(52).fill(0);
  for (const c of commitsTs) {
    const age = now - c.committerDate;
    const idx = 51 - Math.floor(age / WEEK_SECONDS);
    if (idx >= 0 && idx < 52) weeksArr[idx]++;
  }
  const maxWeek = Math.max(1, ...weeksArr);
  const bars: Array<ReturnType<typeof html>> = [];
  weeksArr.forEach((v, i) => {
    const h = Math.max(1, (v / maxWeek) * 80);
    bars.push(html`<rect x="${i * 4}" y="${(90 - h).toFixed(1)}" width="3" height="${h.toFixed(1)}" fill="var(--spark)"><title>${v} commits</title></rect>`);
  });
  const activitySvg = html`<svg class="activitybars" width="212" height="92" viewBox="0 0 212 92" role="img" aria-label="52 week activity">${bars}</svg>`;
  const codeFreqFrag = `/_/frag/codefreq?repo=${encodeURIComponent(repo.id)}&ref=${encodeURIComponent(ref)}`;
  const body = html`
<div class="pagehead"><h1>Insights</h1> <span class="muted small">ref ${ref}${sha ? ` · ${sha.slice(0, 7)}` : ''}</span></div>
${insightsTabs(base, 'overview')}
<section class="panesection"><h2>Languages</h2>${languageBar(langs.bar)}
<div class="small"><a href="${base}/-/insights/languages">Language details</a></div>
</section>
<section class="panesection"><h2>Activity (52 weeks)</h2>${activitySvg}
<div class="small"><a href="${base}/-/insights/activity">Activity details and punch card</a></div>
</section>
<section class="panesection"><h2>Top contributors</h2>
${contribs.slice(0, 5).map((c) => html`<div>${avatar(c.email, c.name, 20)} ${c.name} <span class="muted small">${c.commits} commits</span></div>`)}
<div class="small"><a href="${base}/-/insights/contributors">All contributors</a></div>
</section>
<section class="panesection"><h2>Code frequency</h2>${frag(codeFreqFrag, 'Load code frequency')}</section>`;
  return repoLayout(state, repo, 'Insights', 'insights', body);
}

/** Languages subpage. */
export async function languagesPage(state: AppState, repo: Repo, refParam: string | null): Promise<string> {
  const def = (await defaultBranch(repo)) ?? 'HEAD';
  const ref = refParam ?? def;
  const sha = await verifyCommit(repo, ref);
  const langs = sha ? await computeLanguages(repo, sha) : { bar: [], below: [], totalBytes: 0, belowBytes: 0 };
  const body = html`<div class="pagehead"><h1>Languages</h1></div>
${insightsTabs(`/${escapeRepoId(repo.id)}`, 'languages')}
<section class="panesection">${languageBar(langs.bar)}
${languageTables(langs)}</section>`;
  return repoLayout(state, repo, 'Languages', 'insights', body);
}

/** Contributors subpage with stacked weekly SVG. */
export async function contributorsPage(state: AppState, repo: Repo, refParam: string | null): Promise<string> {
  const def = (await defaultBranch(repo)) ?? 'HEAD';
  const ref = refParam ?? def;
  const sha = await verifyCommit(repo, ref);
  const contribs = sha ? await contributors(repo, sha) : [];
  const palette = ['var(--graph-1)','var(--graph-2)','var(--graph-3)','var(--graph-4)','var(--graph-5)','var(--graph-6)','var(--graph-7)','var(--graph-8)'];
  let chart: ReturnType<typeof html> = html``;
  if (sha && contribs.length) {
    const top = contribs.slice(0, 20);
    const weekMap = new Map<string, Map<number, number>>(); // email -> weekStart->count
    const allWeeks = new Set<number>();
    const nowWeek = Math.floor(Date.now() / 1000 / WEEK_SECONDS) * WEEK_SECONDS;
    for (let i = 0; i < 52; i++) allWeeks.add(nowWeek - i * WEEK_SECONDS);
    for (const c of top) weekMap.set(c.email, c.weeks);
    const weeks = [...allWeeks].sort((a, b) => a - b);
    const totals = weeks.map((w) => top.reduce((sum, c) => sum + (weekMap.get(c.email)?.get(w) ?? 0), 0));
    const max = Math.max(1, ...totals);
    const bw = 400 / 52;
    const rects: Array<ReturnType<typeof html>> = [];
    weeks.forEach((w, wi) => {
      let yBase = 80;
      top.forEach((c, ci) => {
        const v = weekMap.get(c.email)?.get(w) ?? 0;
        if (!v) return;
        const h = (v / max) * 70;
        rects.push(html`<rect x="${(wi * bw).toFixed(1)}" y="${(yBase - h).toFixed(1)}" width="${Math.max(1, bw - 0.5).toFixed(1)}" height="${h.toFixed(1)}" fill="${palette[ci % palette.length]}"><title>${c.name}: ${v}</title></rect>`);
        yBase -= h;
      });
    });
    chart = html`<section class="panesection"><h2>Commits per week</h2><svg width="420" height="92" viewBox="0 0 420 92" role="img" aria-label="Contributors per week">${rects}</svg></section>`;
  }
  const tableRows = contribs.map((c) => html`<tr><td>${avatar(c.email, c.name, 20)}</td><td>${c.name} <span class="muted small">&lt;${c.email}&gt;</span></td><td>${c.commits}</td><td>${c.first ? fmtDate(c.first) : '—'}</td><td>${c.last ? fmtDate(c.last) : '—'}</td></tr>`);
  const body = html`<div class="pagehead"><h1>Contributors</h1></div>
${insightsTabs(`/${escapeRepoId(repo.id)}`, 'contributors')}
${chart}
<section class="panesection"><h2>Authors</h2>
<table class="datatable"><thead><tr><th></th><th>Author</th><th>Commits</th><th>First</th><th>Last</th></tr></thead><tbody>
${tableRows}
</tbody></table></section>`;
  return repoLayout(state, repo, 'Contributors', 'insights', body);
}

/** Activity subpage. */
export async function activityPage(state: AppState, repo: Repo, refParam: string | null): Promise<string> {
  const def = (await defaultBranch(repo)) ?? 'HEAD';
  const ref = refParam ?? def;
  const commits = await listCommits(repo, { ref, limit: 2000 }).catch(() => []);
  const byDay = new Map<string, number>();
  for (const c of commits) {
    const k = new Date(c.committerDate * 1000).toISOString().slice(0, 10);
    byDay.set(k, (byDay.get(k) ?? 0) + 1);
  }
  const punch = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  for (const c of commits) {
    const d = new Date(c.committerDate * 1000);
    punch[(d.getDay() + 6) % 7][d.getHours()]++;
  }
  const punchMax = Math.max(1, ...punch.flat());
  const dayNames = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const punchRows = punch.map((row, di) => html`<tr><th>${dayNames[di]}</th>${row.map((v, hi) => {
    const level = v === 0 ? 0 : Math.min(4, Math.ceil((v / punchMax) * 4));
    return html`<td><span class="punchcell punch-${level}" title="${dayNames[di]} ${hi}:00 — ${v} commits"></span></td>`;
  })}</tr>`);
  const body = html`<div class="pagehead"><h1>Activity</h1></div>
${insightsTabs(`/${escapeRepoId(repo.id)}`, 'activity')}
<section class="panesection"><h2>Day × hour punch card</h2><table class="punchtable"><tbody>${punchRows}</tbody></table></section>
<section class="panesection"><h2>Commits by day</h2>
<table class="datatable"><tbody>${[...byDay.entries()].sort().reverse().slice(0, 100).map(([d, n]) => html`<tr><td>${d}</td><td>${n} commits</td></tr>`)}</tbody></table></section>`;
  return repoLayout(state, repo, 'Activity', 'insights', body);
}

/** Code frequency fragment HTML. */
export async function codeFrequencyFragment(repo: Repo, ref: string): Promise<string> {
  const data = await codeFrequency(repo, ref).catch(() => []);
  if (data.length === 0) return '<div class="muted">No data.</div>';
  const max = Math.max(1, ...data.map((d) => d.added + d.deleted));
  const bw = Math.max(2, 600 / data.length);
  let rects = '';
  data.forEach((d, i) => {
    const hAdd = (d.added / max) * 60;
    const hDel = (d.deleted / max) * 60;
    rects += `<rect x="${(i * bw).toFixed(1)}" y="${(70 - hAdd).toFixed(1)}" width="${Math.max(1, bw - 0.5)}" height="${hAdd.toFixed(1)}" fill="var(--add-fg)"><title>+${d.added} −${d.deleted} (week of ${new Date(d.week * 1000).toISOString().slice(0, 10)})</title></rect>`;
    rects += `<rect x="${(i * bw).toFixed(1)}" y="${(70 + hAdd).toFixed(1)}" width="${Math.max(1, bw - 0.5)}" height="${hDel.toFixed(1)}" fill="var(--del-fg)"><title>+${d.added} −${d.deleted}</title></rect>`;
  });
  return `<svg width="620" height="140" viewBox="0 0 620 140" role="img" aria-label="Code frequency"><line x1="0" y1="70" x2="620" y2="70" stroke="var(--border)"/>${rects}</svg><div class="muted small">${data.length} weeks · green additions above axis, red deletions below.</div>`;
}

/** Cached commit fields for the global activity feed (the Repo is added by the caller). */
interface RecentCommit { sha: string; subject: string; date: number; author: string; email: string }

/** True for values shaped like a persisted RecentCommit. */
function isRecentCommit(value: unknown): value is RecentCommit {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const o = value as Record<string, unknown>;
  return typeof o['sha'] === 'string' && typeof o['subject'] === 'string'
    && typeof o['date'] === 'number' && Number.isFinite(o['date'])
    && typeof o['author'] === 'string' && typeof o['email'] === 'string';
}

/** True for arrays of RecentCommit. */
function isRecentCommitList(value: unknown): value is RecentCommit[] {
  return Array.isArray(value) && value.every(isRecentCommit);
}

/** Commits from the last 30 days for one repo, cached by repo fingerprint. */
async function recentCommits(state: AppState, repo: Repo): Promise<RecentCommit[]> {
  const fp = await fingerprint(state, repo);
  const key = `recent:${repo.id}:${fp}`;
  const cached = state.cache.getValidated(key, isRecentCommitList);
  if (cached) return cached;
  const commits = await listCommits(repo, { ref: '--all', limit: 200, allRefs: true, since: '30.days.ago' }).catch(() => []);
  const value: RecentCommit[] = commits.map((c) => ({
    sha: c.sha, subject: c.subject, date: c.committerDate, author: c.authorName, email: c.authorEmail,
  }));
  state.cache.set(key, value, approxBytes(value));
  return value;
}

/** Global activity /_/activity. */
export async function globalActivityPage(state: AppState, params: URLSearchParams): Promise<string> {
  const mine = params.get('mine') === '1';
  const dateFilter = params.get('date') ?? '';
  const all: Array<{ repo: Repo; sha: string; subject: string; date: number; author: string; email: string }> = [];
  for (const repo of state.repos) {
    const commits = await recentCommits(state, repo);
    for (const c of commits) {
      if (mine && state.meEmails.length && !state.meEmails.map((e) => e.toLowerCase()).includes(c.email.toLowerCase())) continue;
      if (dateFilter && new Date(c.date * 1000).toISOString().slice(0, 10) !== dateFilter) continue;
      all.push({ repo, sha: c.sha, subject: c.subject, date: c.date, author: c.author, email: c.email });
    }
  }
  all.sort((a, b) => b.date - a.date);
  const top = all.slice(0, 200);
  const groups = new Map<string, typeof top>();
  for (const c of top) {
    const k = new Date(c.date * 1000).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
    const list = groups.get(k) ?? []; list.push(c); groups.set(k, list);
  }
  const body = html`
<div class="pagehead"><h1>Global activity</h1>
<form method="get" class="toolbar"><label><input type="checkbox" name="mine" value="1" ${mine ? 'checked' : ''}> Mine only</label><label class="field"><span>Date:</span><input name="date" type="date" value="${dateFilter}"></label><button type="submit">Filter</button></form></div>
${[...groups.entries()].map(([label, list]) => html`<section class="commitgroup"><h3>${label}</h3>${list.map((c) => html`<div class="tablerow"><a href="/${escapeRepoId(c.repo.id)}">${c.repo.name}</a> ${avatar(c.email, c.author, 18)} <a href="/${escapeRepoId(c.repo.id)}/-/commit/${c.sha}">${c.subject}</a> <span class="muted small">${c.author} · ${relTime(c.date)}</span></div>`)}</section>`)}
${top.length ? '' : html`<div class="box muted">No recent activity.</div>`}`;
  return layout(state, 'Activity', body);
}
