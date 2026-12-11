/** In-memory LRU cache plus optional on-disk warm cache (only writer). */
import { mkdir, rename, unlink } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

/** Upper bound on warm.json size accepted on load (larger files are ignored). */
const MAX_WARM_FILE_BYTES = 32 * 1024 * 1024;
/** Upper bound on warm entries accepted on load. */
const MAX_WARM_ENTRIES = 10000;
/** Upper bound on summed (recomputed) warm entry sizes accepted on load. */
const MAX_WARM_TOTAL_BYTES = 256 * 1024 * 1024;

interface Entry<T> { value: T; bytes: number; }

/** Byte-bounded LRU cache. */
export class LruCache<T> {
  private map = new Map<string, Entry<T>>();
  private total = 0;
  readonly maxBytes: number;
  constructor(maxBytes: number) {
    this.maxBytes = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : 0;
  }
  get(key: string): T | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    this.map.delete(key);
    this.map.set(key, e);
    return e.value;
  }
  /** Returns the value only if it satisfies guard; otherwise undefined (no cast needed by callers). */
  getValidated<U>(key: string, guard: (value: unknown) => value is U): U | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    const value: unknown = e.value;
    if (!guard(value)) return undefined;
    this.map.delete(key);
    this.map.set(key, e);
    return value;
  }
  set(key: string, value: T, bytes: number): void {
    // Validate before mutating: an oversize/invalid update must neither
    // evict the existing entry nor poison the running total (NaN/negative).
    if (!Number.isFinite(bytes) || bytes < 0) return;
    if (bytes > this.maxBytes) return;
    const old = this.map.get(key);
    if (old) { this.total -= old.bytes; this.map.delete(key); }
    while (this.total + bytes > this.maxBytes && this.map.size > 0) {
      const first = this.map.keys().next().value;
      if (first === undefined) break;
      const ev = this.map.get(first);
      if (ev) this.total -= ev.bytes;
      this.map.delete(first);
    }
    this.map.set(key, { value, bytes });
    this.total += bytes;
  }
  delete(key: string): void {
    const e = this.map.get(key);
    if (e) { this.total -= e.bytes; this.map.delete(key); }
  }
  clear(): void { this.map.clear(); this.total = 0; }
  get size(): number { return this.map.size; }
  /** Snapshot of current entries (oldest first) without changing recency. */
  snapshot(): Array<{ key: string; value: T; bytes: number }> {
    return [...this.map.entries()].map(([key, e]) => ({ key, value: e.value, bytes: e.bytes }));
  }
}

/** Approximate byte size of a value for LRU accounting. */
export function approxBytes(value: unknown): number {
  if (typeof value === 'string') return value.length * 2;
  try {
    const text: unknown = JSON.stringify(value);
    return typeof text === 'string' ? text.length : 1024;
  } catch { return 1024; }
}

function ensureInside(dir: string, file: string): string {
  const absDir = resolve(dir);
  const abs = resolve(join(absDir, file));
  if (!(abs === absDir || abs.startsWith(absDir + sep))) {
    throw new Error('Warm cache path escapes cache dir');
  }
  return abs;
}

/** Persists warm-cache JSON under cacheDir only, atomically via tmp+rename. */
export async function saveWarmCache(dir: string, name: string, data: unknown): Promise<void> {
  const abs = ensureInside(dir, name);
  await mkdir(dir, { recursive: true });
  const tmp = `${abs}.tmp-${process.pid}-${Date.now()}`;
  try {
    await Bun.write(tmp, JSON.stringify(data));
    await rename(tmp, abs);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
}

/** Loads warm-cache JSON from cacheDir only; oversize files are ignored. */
export async function loadWarmCache(dir: string, name: string): Promise<unknown> {
  const abs = ensureInside(dir, name);
  try {
    const file = Bun.file(abs);
    if (file.size > MAX_WARM_FILE_BYTES) return undefined;
    const text = await file.text();
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    return undefined;
  }
}

/** One persisted repo-summary entry (key embeds repo id + fingerprint). */
export interface WarmSummaryEntry { key: string; value: unknown; bytes: number; }

/** Persisted Home-page activity for one repo (heat = my commits per ISO day). */
export interface HomeActivity { mine: boolean; heat: Array<[string, number]>; }

/** True for `YYYY-MM-DD` strings that are real calendar days. */
function isIsoDayKey(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** Strict runtime guard for cached Home activity values (untrusted input included). */
export function isHomeActivityValue(value: unknown): value is HomeActivity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const o = value as Record<string, unknown>;
  if (typeof o['mine'] !== 'boolean') return false;
  const heat = o['heat'];
  if (!Array.isArray(heat)) return false;
  return heat.every((entry) => Array.isArray(entry) && entry.length === 2
    && typeof entry[0] === 'string' && isIsoDayKey(entry[0])
    && typeof entry[1] === 'number' && Number.isInteger(entry[1]) && entry[1] >= 0);
}

/** On-disk warm cache document written by saveWarmSummaries. */
export interface WarmCacheData {
  version: 1;
  savedAt: string;
  summaries: WarmSummaryEntry[];
  /** Home activity entries (`home:` keys); absent in older warm files, parsed as empty. */
  activity: WarmSummaryEntry[];
}

/** Both entry kinds loaded from the warm cache. */
export interface WarmEntries {
  summaries: WarmSummaryEntry[];
  activity: WarmSummaryEntry[];
}

/** True for values shaped like a persisted RepoSummary. */
export function isWarmSummaryValue(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const o = value as Record<string, unknown>;
  const isFiniteNum = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v);
  const isNullableNum = (v: unknown): boolean => v === undefined || isFiniteNum(v);
  const isNullableStr = (v: unknown): boolean => v === undefined || v === null || typeof v === 'string';
  const topics = o['topics'];
  const spark = o['spark'];
  return typeof o['description'] === 'string'
    && Array.isArray(topics) && topics.every((x) => typeof x === 'string')
    && isFiniteNum(o['branchCount'])
    && isFiniteNum(o['tagCount'])
    && isFiniteNum(o['updated'])
    && Array.isArray(spark) && spark.every((x) => isFiniteNum(x))
    && isNullableStr(o['license']) && isNullableStr(o['language']) && isNullableStr(o['languageColor'])
    && isNullableNum(o['dirty']) && isNullableNum(o['ahead']) && isNullableNum(o['behind'])
    && isNullableNum(o['sizeBytes'])
    && (o['shallow'] === undefined || typeof o['shallow'] === 'boolean');
}

/** Builds the warm-cache document from current summary and Home activity entries. */
export function buildWarmCacheData(cache: LruCache<unknown>, savedAt: string): WarmCacheData {
  const summaries: WarmSummaryEntry[] = [];
  const activity: WarmSummaryEntry[] = [];
  for (const e of cache.snapshot()) {
    if (e.key.startsWith('summary:')) {
      if (!isWarmSummaryValue(e.value)) continue;
      summaries.push({ key: e.key, value: e.value, bytes: e.bytes });
    } else if (e.key.startsWith('home:')) {
      if (!isHomeActivityValue(e.value)) continue;
      activity.push({ key: e.key, value: e.value, bytes: e.bytes });
    }
  }
  return { version: 1, savedAt, summaries, activity };
}

/** Validates an untrusted parsed warm-cache document. */
export function parseWarmCacheData(raw: unknown): WarmCacheData | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (rec['version'] !== 1) return null;
  const savedAt = rec['savedAt'];
  if (typeof savedAt !== 'string') return null;
  const items = rec['summaries'];
  if (!Array.isArray(items)) return null;
  const summaries: WarmSummaryEntry[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  for (const item of items) {
    if (summaries.length >= MAX_WARM_ENTRIES) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const it = item as Record<string, unknown>;
    const key = it['key'];
    if (typeof key !== 'string' || !key.startsWith('summary:') || seen.has(key)) continue;
    if (!isWarmSummaryValue(it['value'])) continue;
    // Never trust persisted byte counts (a corrupt bytes:1 would bypass the
    // cache bound); recompute from the value and enforce the total cap.
    const bytes = approxBytes(it['value']);
    if (!Number.isFinite(bytes) || bytes < 0 || totalBytes + bytes > MAX_WARM_TOTAL_BYTES) continue;
    seen.add(key);
    totalBytes += bytes;
    summaries.push({ key, value: it['value'], bytes });
  }
  // Home activity entries share the entry-count and total-byte caps above.
  // A missing/invalid activity array (older warm files) parses as empty.
  const activity: WarmSummaryEntry[] = [];
  const rawActivity = rec['activity'];
  if (Array.isArray(rawActivity)) {
    for (const item of rawActivity) {
      if (summaries.length + activity.length >= MAX_WARM_ENTRIES) break;
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const it = item as Record<string, unknown>;
      const key = it['key'];
      if (typeof key !== 'string' || !key.startsWith('home:') || seen.has(key)) continue;
      if (!isHomeActivityValue(it['value'])) continue;
      const bytes = approxBytes(it['value']);
      if (!Number.isFinite(bytes) || bytes < 0 || totalBytes + bytes > MAX_WARM_TOTAL_BYTES) continue;
      seen.add(key);
      totalBytes += bytes;
      activity.push({ key, value: it['value'], bytes });
    }
  }
  return { version: 1, savedAt, summaries, activity };
}

/** Persists current repo summaries to warm.json under cacheDir; returns count written. */
export async function saveWarmSummaries(dir: string, cache: LruCache<unknown>): Promise<number> {
  const data = buildWarmCacheData(cache, new Date().toISOString());
  await saveWarmCache(dir, 'warm.json', data);
  return data.summaries.length;
}

/** Loads validated warm summaries from cacheDir (empty when absent/corrupt). */
export async function loadWarmSummaries(dir: string): Promise<WarmSummaryEntry[]> {
  const parsed = parseWarmCacheData(await loadWarmCache(dir, 'warm.json'));
  return parsed ? parsed.summaries : [];
}

/** Loads validated warm Home activity entries from cacheDir (empty when absent/corrupt). */
export async function loadWarmActivity(dir: string): Promise<WarmSummaryEntry[]> {
  const parsed = parseWarmCacheData(await loadWarmCache(dir, 'warm.json'));
  return parsed ? parsed.activity : [];
}

/** Loads both validated warm entry kinds from cacheDir (empty when absent/corrupt). */
export async function loadWarmEntries(dir: string): Promise<WarmEntries> {
  const parsed = parseWarmCacheData(await loadWarmCache(dir, 'warm.json'));
  return parsed ? { summaries: parsed.summaries, activity: parsed.activity } : { summaries: [], activity: [] };
}
