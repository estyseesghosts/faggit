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
