/** Per-repo cat-file access with a persistent batch pool and one-shot fallback. */
import type { GitTarget, PersistentProc } from './exec';
import { runGit, spawnPersistent } from './exec';

interface PoolEntry { proc: PersistentProc; reader: ReadableStreamDefaultReader<Uint8Array>; buffer: Uint8Array; idleTimer: ReturnType<typeof setTimeout> | null; broken: boolean; }

const pools = new Map<string, PoolEntry>();
let totalProcs = 0;
const MAX_PROCS = 32;

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0); out.set(b, a.length);
  return out;
}

/** Reads from pool stream until predicate satisfied; keeps leftover buffered. */
async function readUntil(entry: PoolEntry, pred: (buf: Uint8Array) => boolean): Promise<Uint8Array> {
  const deadline = Date.now() + 5000;
  while (!pred(entry.buffer)) {
    if (Date.now() > deadline) throw new Error('cat-file pool timeout');
    const readPromise = entry.reader.read();
    const remaining = Math.max(1, deadline - Date.now());
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      setTimeout(() => reject(new Error('cat-file pool timeout')), remaining);
    });
    const { done, value } = await Promise.race([readPromise, timeoutPromise]);
    if (done) throw new Error('cat-file pool EOF');
    entry.buffer = concatBytes(entry.buffer, value);
  }
  return entry.buffer;
}

function findByte(buf: Uint8Array, byte: number, from = 0): number {
  for (let i = from; i < buf.length; i++) if (buf[i] === byte) return i;
  return -1;
}

/** Gets or creates a pool entry for a repo. */
function getPool(target: GitTarget): PoolEntry | null {
  const existing = pools.get(target.gitDir);
  if (existing && !existing.broken) {
    if (existing.idleTimer) { clearTimeout(existing.idleTimer); existing.idleTimer = null; }
    return existing;
  }
  if (totalProcs >= MAX_PROCS) return null;
  try {
    const proc = spawnPersistent(target, ['cat-file', '--batch-command', '-z']);
    const entry: PoolEntry = { proc, reader: proc.stdout.getReader(), buffer: new Uint8Array(), idleTimer: null, broken: false };
    pools.set(target.gitDir, entry);
    totalProcs++;
    proc.exited.then(() => { entry.broken = true; }).catch(() => { entry.broken = true; });
    return entry;
  } catch {
    return null;
  }
}

function scheduleClose(target: GitTarget, entry: PoolEntry): void {
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  entry.idleTimer = setTimeout(() => {
    if (pools.get(target.gitDir) === entry) {
      pools.delete(target.gitDir);
      totalProcs = Math.max(0, totalProcs - 1);
      entry.proc.kill();
    }
  }, 60000);
}

/** Fetches object type/size/contents via the pool (falls back to one-shot). */
export async function catFileContents(target: GitTarget, oid: string): Promise<Uint8Array | null> {
  const entry = getPool(target);
  if (entry) {
    try {
      const cmd = `contents ${oid}\x00`;
      entry.proc.stdin.write(new TextEncoder().encode(cmd));
      // With -z, response: "<oid> <type> <size>\0<contents>\0" ? batch-command -z uses NUL after header line? contents are followed by NUL.
      // Read header line terminated by \n or \0.
      await readUntil(entry, (b) => findByte(b, 10) >= 0 || findByte(b, 0) >= 0);
      let sepIdx = findByte(entry.buffer, 10);
      let sepByte = 10;
      if (sepIdx < 0 || (findByte(entry.buffer, 0) >= 0 && findByte(entry.buffer, 0) < sepIdx)) { sepIdx = findByte(entry.buffer, 0); sepByte = 0; }
      const header = new TextDecoder().decode(entry.buffer.slice(0, sepIdx));
      const parts = header.trim().split(/\s+/);
      if (parts[1] === 'missing' || parts[0] === 'missing') throw new Error('missing');
      const size = Number(parts[2] ?? parts[1]);
      if (!Number.isFinite(size)) throw new Error('bad cat-file header');
      const start = sepIdx + 1;
      await readUntil(entry, (b) => b.length >= start + size + 1);
      const content = entry.buffer.slice(start, start + size);
      entry.buffer = entry.buffer.slice(start + size + 1);
      scheduleClose(target, entry);
      void sepByte;
      return content;
    } catch {
      entry.broken = true;
      pools.delete(target.gitDir);
      totalProcs = Math.max(0, totalProcs - 1);
      entry.proc.kill();
      // fall through to one-shot
    }
  }
  const r = await runGit(target, ['cat-file', '-p', oid]);
  return r.ok ? r.stdout : null;
}

/** Fetches object info via one-shot cat-file. */
export async function catFileInfo(target: GitTarget, oid: string): Promise<{ type: string; size: number } | null> {
  const r = await runGit(target, ['cat-file', '-s', oid]);
  if (!r.ok) return null;
  const size = Number(r.text.trim());
  const t = await runGit(target, ['cat-file', '-t', oid]);
  if (!t.ok) return null;
  return { type: t.text.trim(), size: Number.isFinite(size) ? size : 0 };
}

/** Resolves a rev:path or oid to its id. */
export async function revParseOid(target: GitTarget, rev: string): Promise<string | null> {
  const r = await runGit(target, ['rev-parse', '--verify', '--end-of-options', rev]);
  return r.ok ? r.text.trim() : null;
}
