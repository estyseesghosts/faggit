/** In-memory LRU cache plus optional on-disk warm cache (only writer). */
import { mkdir } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

interface Entry<T> { value: T; bytes: number; }

/** Byte-bounded LRU cache. */
export class LruCache<T> {
  private map = new Map<string, Entry<T>>();
  private total = 0;
  readonly maxBytes: number;
  constructor(maxBytes: number) { this.maxBytes = maxBytes; }
  get(key: string): T | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    this.map.delete(key);
    this.map.set(key, e);
    return e.value;
  }
  set(key: string, value: T, bytes: number): void {
    const old = this.map.get(key);
    if (old) { this.total -= old.bytes; this.map.delete(key); }
    if (bytes > this.maxBytes) return;
    while (this.total + bytes > this.maxBytes && this.map.size > 0) {
      const first = this.map.keys().next().value as string;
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
  try { return JSON.stringify(value).length; } catch { return 1024; }
}

function ensureInside(dir: string, file: string): string {
  const absDir = resolve(dir);
  const abs = resolve(join(absDir, file));
  if (!(abs === absDir || abs.startsWith(absDir + sep))) {
    throw new Error('Warm cache path escapes cache dir');
  }
  return abs;
}

/** Persists warm-cache JSON under cacheDir only. */
export async function saveWarmCache(dir: string, name: string, data: unknown): Promise<void> {
  const abs = ensureInside(dir, name);
  await mkdir(dir, { recursive: true });
  await Bun.write(abs, JSON.stringify(data));
}

/** Loads warm-cache JSON from cacheDir only. */
export async function loadWarmCache(dir: string, name: string): Promise<unknown> {
  const abs = ensureInside(dir, name);
  try {
    const text = await Bun.file(abs).text();
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    return undefined;
  }
}

/** One persisted repo-summary entry (key embeds repo id + fingerprint). */
export interface WarmSummaryEntry { key: string; value: unknown; bytes: number; }

/** On-disk warm cache document written by saveWarmSummaries. */
export interface WarmCacheData {
  version: 1;
  savedAt: string;
  summaries: WarmSummaryEntry[];
}

/** True for values shaped like a persisted RepoSummary. */
export function isWarmSummaryValue(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const o = value as Record<string, unknown>;
  return typeof o['description'] === 'string'
    && Array.isArray(o['topics'])
    && typeof o['branchCount'] === 'number'
    && typeof o['tagCount'] === 'number'
    && typeof o['updated'] === 'number'
    && Array.isArray(o['spark']);
}

/** Builds the warm-cache document from current summary entries only. */
export function buildWarmCacheData(cache: LruCache<unknown>, savedAt: string): WarmCacheData {
  const summaries: WarmSummaryEntry[] = [];
  for (const e of cache.snapshot()) {
    if (!e.key.startsWith('summary:')) continue;
    if (!isWarmSummaryValue(e.value)) continue;
    summaries.push({ key: e.key, value: e.value, bytes: e.bytes });
  }
  return { version: 1, savedAt, summaries };
}

/** Validates an untrusted parsed warm-cache document. */
export function parseWarmCacheData(raw: unknown): WarmCacheData | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  if (rec['version'] !== 1) return null;
  if (typeof rec['savedAt'] !== 'string') return null;
  if (!Array.isArray(rec['summaries'])) return null;
  const summaries: WarmSummaryEntry[] = [];
  for (const item of rec['summaries'] as unknown[]) {
    if (!item || typeof item !== 'object') continue;
    const it = item as Record<string, unknown>;
    if (typeof it['key'] !== 'string' || !(it['key'] as string).startsWith('summary:')) continue;
    if (!isWarmSummaryValue(it['value'])) continue;
    const bytes = typeof it['bytes'] === 'number' && it['bytes'] > 0 ? it['bytes'] : approxBytes(it['value']);
    summaries.push({ key: it['key'] as string, value: it['value'], bytes });
  }
  return { version: 1, savedAt: rec['savedAt'] as string, summaries };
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
