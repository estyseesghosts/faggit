/** Languages, contributors, activity, sparklines, code frequency. */
import { join } from 'node:path';
import type { Repo } from '../context';
import { runGit } from './exec';
import { targetOf } from './repo';
import { listAllFiles } from './tree';
import { readBlobAt, decodeText } from './blob';
import { revParseOid } from './catfile';
import languagesData from '../render/languages.json';

const LANG_RAW: unknown = languagesData;

function langInfoFrom(value: unknown): LangInfo | null {
  if (!value || typeof value !== 'object') return null;
  const o = value as Record<string, unknown>;
  if (typeof o['name'] === 'string' && typeof o['color'] === 'string') {
    return { name: o['name'] as string, color: o['color'] as string };
  }
  return null;
}

function langByKey(key: string): LangInfo | null {
  if (!LANG_RAW || typeof LANG_RAW !== 'object') return null;
  return langInfoFrom((LANG_RAW as Record<string, unknown>)[key]);
}

/** Language info. */
export interface LangInfo { name: string; color: string; }

/** Known data/prose types excluded from language bar. */
const DATA_LANGS = new Set(['JSON', 'YAML', 'Markdown', 'CSV', 'TOML', 'XML', 'Text', 'Other', 'Ignore List', 'Git Attributes']);

/** Looks up language by filename then extension (pure, testable). */
export function languageForPath(path: string): LangInfo | null {
  const base = path.split('/').pop() ?? path;
  if (LANG_RAW && typeof LANG_RAW === 'object') {
    const byFilename = (LANG_RAW as Record<string, unknown>)['__filenames__'];
    if (byFilename && typeof byFilename === 'object') {
      const hit = langInfoFrom((byFilename as Record<string, unknown>)[base]);
      if (hit) return hit;
    }
  }
  const dot = base.lastIndexOf('.');
  if (dot > 0) {
    const hit = langByKey(base.slice(dot + 1).toLowerCase());
    if (hit) return hit;
  }
  if (base.startsWith('.') && base.length > 1) {
    const hit = langByKey(base.slice(1).toLowerCase());
    if (hit) return hit;
  }
  return null;
}

/** Language from shebang line. */
export function languageFromShebang(firstLines: string): LangInfo | null {
  const first = firstLines.split('\n')[0] ?? '';
  if (!first.startsWith('#!')) return null;
  const l = first.toLowerCase();
  const rules: Array<[RegExp, string]> = [
    [/python/, 'py'], [/node|nodejs/, 'js'], [/ruby/, 'rb'], [/perl/, 'pl'],
    [/^#!.*\bsh\b|bash|zsh/, 'sh'], [/php/, 'php'], [/lua/, 'lua'], [/Rscript|\bR\b/, 'r'],
  ];
  for (const [re, key] of rules) {
    if (re.test(l)) {
      const hit = langByKey(key);
      if (hit) return hit;
    }
  }
  return null;
}

/** Vendored/generated path heuristics. */
export function isVendoredPath(path: string): boolean {
  const p = path.toLowerCase();
  if (/(^|\/)(node_modules|vendor|third_party|dist|build)\//.test(p)) return true;
  if (/\.min\.(js|css)$/.test(p)) return true;
  if (p.endsWith('.lock') || p.endsWith('package-lock.json') || p.endsWith('yarn.lock')) return true;
  if (p.endsWith('go.sum')) return true;
  return false;
}

/** Language aggregation result. */
export interface LanguageStat {
  name: string;
  color: string;
  bytes: number;
  files: number;
  /** Total lines across the language's files, or null when not counted. */
  lines: number | null;
  /**
   * Percentage share rounded to one decimal. Bar entries are shares of the
   * bar total and sum to 100.0; below entries are shares of all counted
   * tracked bytes (bar + below).
   */
  pct: number;
}

export interface LanguageResult {
  bar: LanguageStat[];
  below: LanguageStat[];
  /** Bytes counted toward the bar (programming/markup languages). */
  totalBytes: number;
  /** Bytes listed below the bar (data/prose/unknown). */
  belowBytes: number;
}

/** Options for computeLanguages. */
export interface ComputeLanguagesOptions {
  /** Count lines via one `git grep -c` pass. Home summaries skip it. */
  countLines?: boolean;
}

/** One counted file before aggregation. */
interface LanguageFileRecord {
  path: string;
  size: number;
  name: string;
  color: string;
  isData: boolean;
}

/** Running per-language totals before percentages are assigned. */
interface LanguageAgg {
  name: string;
  color: string;
  bytes: number;
  files: number;
  lines: number;
  linesKnown: boolean;
  linesComplete: boolean;
  isData: boolean;
}

/** File cap for the line-count pass; beyond it lines stay null. */
const MAX_LINE_COUNT_FILES = 20000;

/** Memoized results by gitDir:sha:mode (a tree is immutable per sha). */
const languageMemo = new Map<string, Promise<LanguageResult>>();
const MAX_LANGUAGE_MEMO = 64;

/**
 * Parses `git grep -c -z` output. Format: `<rev>:<path>\0<count>\n` repeating,
 * so after the first path each NUL-token is `<count>\n<rev>:<next-path>` and
 * the last token is just `<count>\n`. Paths may contain `:` or `\n`.
 */
export function parseGrepLineCounts(text: string, rev: string): Map<string, number> {
  const counts = new Map<string, number>();
  const prefix = `${rev}:`;
  const stripRev = (head: string): string => (head.startsWith(prefix) ? head.slice(prefix.length) : head.slice(head.indexOf(':') + 1));
  let pending: string | null = null;
  for (const tok of text.split('\x00')) {
    if (pending === null) {
      pending = tok ? stripRev(tok) : null;
      continue;
    }
    const nl = tok.indexOf('\n');
    const count = Number.parseInt(nl >= 0 ? tok.slice(0, nl) : tok, 10);
    if (pending && Number.isFinite(count)) counts.set(pending, count);
    const head = nl >= 0 ? tok.slice(nl + 1) : '';
    pending = head ? stripRev(head) : null;
  }
  return counts;
}

/** Resolves a ref to a commit sha (already-sha refs pass through). */
async function resolveLanguageSha(repo: Repo, ref: string): Promise<string> {
  if (/^[0-9a-f]{40}$/.test(ref) || /^[0-9a-f]{64}$/.test(ref)) return ref;
  return (await revParseOid(targetOf(repo), `${ref}^{commit}`)) ?? ref;
}

/** Computes languages for a ref. */
export async function computeLanguages(repo: Repo, ref: string, opts: ComputeLanguagesOptions = {}): Promise<LanguageResult> {
  const countLines = opts.countLines ?? true;
  const sha = await resolveLanguageSha(repo, ref);
  const key = `${repo.gitDir}:${sha}:${countLines ? 'lines' : 'bytes'}`;
  const hit = languageMemo.get(key);
  if (hit) return hit;
  const pending = computeLanguagesUncached(repo, sha, countLines).catch((e: unknown) => {
    languageMemo.delete(key);
    throw e instanceof Error ? e : new Error(String(e));
  });
  languageMemo.set(key, pending);
  while (languageMemo.size > MAX_LANGUAGE_MEMO) {
    const oldest = languageMemo.keys().next().value;
    if (oldest === undefined) break;
    languageMemo.delete(oldest);
  }
  return pending;
}

/** Uncached language computation at a commit sha. */
async function computeLanguagesUncached(repo: Repo, sha: string, countLines: boolean): Promise<LanguageResult> {
  const files = await listAllFiles(repo, sha);
  // check-attr batch for linguist overrides.
  const attrMap = new Map<string, Record<string, string>>();
  const candidates = files.filter((f) => (f.type === 'file' || f.type === 'exec') && f.size >= 0 && f.size < 2 * 1024 * 1024);
  if (candidates.length > 0 && candidates.length <= 20000) {
    const input = candidates.map((c) => c.path).join('\n') + '\n';
    const r = await runGit(targetOf(repo), ['check-attr', `-z`, `--source=${sha}`, '--stdin', 'linguist-language', 'linguist-vendored', 'linguist-generated', 'linguist-documentation'], { input, maxBytes: 32 * 1024 * 1024 });
    if (r.ok) {
      const toks = r.text.split('\x00');
      // Format: path NUL attr NUL info NUL repeating.
      for (let i = 0; i + 2 < toks.length; i += 3) {
        const p = toks[i]; const attr = toks[i + 1]; const info = toks[i + 2].replace(/^\n+/, '');
        if (!p || !attr) continue;
        const cur = attrMap.get(p) ?? {};
        cur[attr] = info;
        attrMap.set(p, cur);
      }
    }
  }
  const records: LanguageFileRecord[] = [];
  for (const f of files) {
    if ((f.type !== 'file' && f.type !== 'exec') || f.size < 0) continue;
    if (isVendoredPath(f.path)) continue;
    const attrs = attrMap.get(f.path) ?? {};
    if (attrs['linguist-vendored'] === 'true' || attrs['linguist-generated'] === 'true' || attrs['linguist-documentation'] === 'true') continue;
    let lang: LangInfo | null = null;
    const override = attrs['linguist-language'];
    if (override && override !== 'unspecified') {
      lang = { name: override, color: colorForLanguageName(override) };
    } else {
      lang = languageForPath(f.path);
    }
    if (!lang) {
      const base = f.path.split('/').pop() ?? '';
      if (!base.includes('.') && f.size <= 1024 * 1024) {
        const bytes = await readBlobAt(repo, sha, f.path);
        if (bytes) lang = languageFromShebang(decodeText(bytes.slice(0, 512)).text);
      }
    }
    if (!lang) lang = { name: 'Other', color: '#999999' };
    records.push({ path: f.path, size: f.size, name: lang.name, color: lang.color, isData: DATA_LANGS.has(lang.name) });
  }
  // One grep pass counts lines per file (binary files are skipped by -I).
  let lineCounts: Map<string, number> | null = null;
  if (countLines && records.length > 0 && records.length <= MAX_LINE_COUNT_FILES) {
    const r = await runGit(targetOf(repo), ['grep', '-c', '-z', '-I', '-e', '^', sha, '--'], { maxBytes: 64 * 1024 * 1024 });
    if (r.ok) lineCounts = parseGrepLineCounts(r.text, sha);
  }
  const agg = new Map<string, LanguageAgg>();
  let barTotal = 0;
  let belowTotal = 0;
  for (const rec of records) {
    const cur = agg.get(rec.name) ?? {
      name: rec.name, color: rec.color, bytes: 0, files: 0,
      lines: 0, linesKnown: false, linesComplete: true, isData: rec.isData,
    };
    cur.bytes += rec.size;
    cur.files += 1;
    if (rec.isData) belowTotal += rec.size;
    else barTotal += rec.size;
    if (lineCounts) {
      const c = lineCounts.get(rec.path);
      if (c !== undefined) {
        cur.lines += c;
        cur.linesKnown = true;
      } else if (rec.size === 0) {
        cur.linesKnown = true;
      } else {
        cur.linesComplete = false;
      }
    }
    agg.set(rec.name, cur);
  }
  const round1 = (n: number): number => Math.round(n * 10) / 10;
  const toStat = (a: LanguageAgg, pct: number): LanguageStat => ({
    name: a.name, color: a.color, bytes: a.bytes, files: a.files,
    lines: a.linesKnown && a.linesComplete ? a.lines : null, pct,
  });
  const byBytesDesc = (a: LanguageAgg, b: LanguageAgg): number => b.bytes - a.bytes;
  const barAll = [...agg.values()].filter((a) => !a.isData).sort(byBytesDesc);
  const belowAll = [...agg.values()].filter((a) => a.isData).sort(byBytesDesc);
  let barAggs = barAll.slice(0, 6);
  if (barAll.length > 6) {
    const rest = barAll.slice(6);
    barAggs = [...barAll.slice(0, 6), {
      name: 'Other', color: '#999999',
      bytes: rest.reduce((s, x) => s + x.bytes, 0),
      files: rest.reduce((s, x) => s + x.files, 0),
      lines: rest.reduce((s, x) => s + x.lines, 0),
      linesKnown: rest.every((x) => x.linesKnown),
      linesComplete: rest.every((x) => x.linesComplete),
      isData: false,
    }];
  }
  const bar: LanguageStat[] = barAggs.map((a) => toStat(a, barTotal > 0 ? round1((a.bytes / barTotal) * 100) : 0));
  // Rounded shares can drift off 100.0; fold the residual into the largest.
  if (bar.length > 0 && barTotal > 0) {
    const residual = round1(100 - bar.reduce((s, l) => s + l.pct, 0));
    if (residual !== 0) {
      let largest = 0;
      barAggs.forEach((a, i) => {
        if (a.bytes > (barAggs[largest]?.bytes ?? 0)) largest = i;
      });
      const target = bar[largest];
      if (target) target.pct = round1(target.pct + residual);
    }
  }
  const trackedTotal = barTotal + belowTotal;
  const below: LanguageStat[] = belowAll.map((a) => toStat(a, trackedTotal > 0 ? round1((a.bytes / trackedTotal) * 100) : 0));
  return { bar, below, totalBytes: barTotal, belowBytes: belowTotal };
}

function colorForLanguageName(name: string): string {
  if (LANG_RAW && typeof LANG_RAW === 'object') {
    for (const v of Object.values(LANG_RAW as Record<string, unknown>)) {
      const hit = langInfoFrom(v);
      if (hit && hit.name === name) return hit.color;
    }
  }
  return '#999999';
}

/** Contributor row. */
export interface Contributor { name: string; email: string; commits: number; first: number; last: number; weeks: Map<number, number>; }

/** Contributors at ref (mailmap-aware via shortlog). */
export async function contributors(repo: Repo, ref: string): Promise<Contributor[]> {
  const r = await runGit(targetOf(repo), ['shortlog', '-sne', ref], { maxBytes: 8 * 1024 * 1024 });
  if (!r.ok && !r.text) return [];
  const out: Contributor[] = [];
  for (const line of r.text.split('\n')) {
    const m = /^\s*(\d+)\s+(.+?)\s*<([^>]*)>/.exec(line);
    if (m) out.push({ name: m[2], email: m[3], commits: Number(m[1]), first: 0, last: 0, weeks: new Map() });
  }
  out.sort((a, b) => b.commits - a.commits);
  return out;
}

/** Weekly commit counts (52 weeks) for sparkline: buckets oldest->newest. */
export function bucketWeeks(timestamps: number[], weeks = 52, now = Date.now() / 1000): number[] {
  const arr = new Array<number>(weeks).fill(0);
  const weekSec = 7 * 86400;
  for (const t of timestamps) {
    const age = now - t;
    if (age < 0) continue;
    const idx = weeks - 1 - Math.floor(age / weekSec);
    if (idx >= 0 && idx < weeks) arr[idx]++;
  }
  return arr;
}

/** Commit timestamps across all refs in last year (for sparklines). */
export async function allCommitTimestamps(repo: Repo): Promise<number[]> {
  const r = await runGit(targetOf(repo), ['log', '--all', '--format=%ct', '--since=52.weeks.ago'], { maxBytes: 16 * 1024 * 1024 });
  if (!r.ok) return [];
  return r.text.split('\n').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n > 0);
}

/** Code frequency weekly additions/deletions. */
export async function codeFrequency(repo: Repo, ref: string): Promise<Array<{ week: number; added: number; deleted: number }>> {
  const r = await runGit(targetOf(repo), ['log', '--numstat', '--format=%ct', '--no-renames', '--no-merges', ref], { timeoutMs: 60000, maxBytes: 64 * 1024 * 1024 });
  const byWeek = new Map<number, { added: number; deleted: number }>();
  if (!r.ok && !r.text) return [];
  let curWeek = -1;
  for (const line of r.text.split('\n')) {
    const t = line.trim();
    if (/^\d{9,11}$/.test(t)) { curWeek = Math.floor(Number(t) / (7 * 86400)) * 7 * 86400; continue; }
    const m = /^(\d+)\t(\d+)\t/.exec(line);
    if (m && curWeek >= 0) {
      const cur = byWeek.get(curWeek) ?? { added: 0, deleted: 0 };
      cur.added += Number(m[1]); cur.deleted += Number(m[2]);
      byWeek.set(curWeek, cur);
    }
  }
  return [...byWeek.entries()].map(([week, v]) => ({ week, added: v.added, deleted: v.deleted })).sort((a, b) => a.week - b.week);
}
