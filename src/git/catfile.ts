/** Per-repo cat-file access with a persistent batch pool and one-shot fallback. */
import type { GitTarget, PersistentProc } from './exec';
import { assertSafeRev, runGit, spawnPersistent } from './exec';

interface PoolEntry {
  proc: PersistentProc;
  reader: ReadableStreamDefaultReader<Uint8Array>;
  buffer: Uint8Array;
  idleTimer: ReturnType<typeof setTimeout> | null;
  broken: boolean;
  /** Promise chain serializing all use of this entry (stdin/reader/buffer). */
  chain: Promise<unknown>;
  /** Set once disposeEntry has run; guards exactly-once slot accounting. */
  disposed: boolean;
}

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
    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('cat-file pool timeout')), remaining);
    });
    try {
      const { done, value } = await Promise.race([readPromise, timeoutPromise]);
      if (done) throw new Error('cat-file pool EOF');
      entry.buffer = concatBytes(entry.buffer, value);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  return entry.buffer;
}

/**
 * Runs fn exclusively against a pool entry. Concurrent callers queue on the
 * entry chain, so stdin writes, reader reads and buffer slicing for one
 * response can never interleave with another request on the same process.
 */
function withEntryLock<T>(entry: PoolEntry, fn: () => Promise<T>): Promise<T> {
  const run = (): Promise<T> => fn();
  const result = entry.chain.then(run, run);
  entry.chain = result.then(() => undefined, () => undefined);
  return result;
}

/**
 * Centralized disposal: removes the entry from the pool and releases its
 * process slot exactly once, whichever path (error, exit, idle close,
 * replacement) gets there first.
 */
function disposeEntry(target: GitTarget, entry: PoolEntry): void {
  if (entry.disposed) return;
  entry.disposed = true;
  entry.broken = true;
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
  }
  if (pools.get(target.gitDir) === entry) pools.delete(target.gitDir);
  totalProcs = Math.max(0, totalProcs - 1);
  entry.proc.kill();
}

function findByte(buf: Uint8Array, byte: number, from = 0): number {
  for (let i = from; i < buf.length; i++) if (buf[i] === byte) return i;
  return -1;
}

/** Gets or creates a pool entry for a repo. */
function getPool(target: GitTarget): PoolEntry | null {
  const existing = pools.get(target.gitDir);
  if (existing && !existing.broken && !existing.disposed) {
    if (existing.idleTimer) { clearTimeout(existing.idleTimer); existing.idleTimer = null; }
    return existing;
  }
  // Replacing a broken entry must release the old slot first, otherwise
  // totalProcs grows without bound and the pool permanently exhausts.
  if (existing) disposeEntry(target, existing);
  if (totalProcs >= MAX_PROCS) return null;
  try {
    const proc = spawnPersistent(target, ['cat-file', '--batch-command', '-z']);
    const entry: PoolEntry = {
      proc,
      reader: proc.stdout.getReader(),
      buffer: new Uint8Array(),
      idleTimer: null,
      broken: false,
      chain: Promise.resolve(),
      disposed: false,
    };
    pools.set(target.gitDir, entry);
    totalProcs++;
    const onExit = (): void => { disposeEntry(target, entry); };
    proc.exited.then(onExit).catch(onExit);
    return entry;
  } catch {
    return null;
  }
}

function scheduleClose(target: GitTarget, entry: PoolEntry): void {
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  entry.idleTimer = setTimeout(() => {
    disposeEntry(target, entry);
  }, 60000);
}

/** Fetches object type/size/contents via the pool (falls back to one-shot). */
export async function catFileContents(target: GitTarget, oid: string): Promise<Uint8Array | null> {
  // The oid is written into the batch protocol on stdin; a newline in it
  // would inject extra batch commands, and a leading '-' is a flag risk
  // for the one-shot fallback below.
  let safeOid: string;
  try {
    safeOid = assertSafeRev(oid);
  } catch {
    return null;
  }
  const entry = getPool(target);
  if (entry) {
    try {
      return await withEntryLock(entry, async () => {
        if (entry.idleTimer) { clearTimeout(entry.idleTimer); entry.idleTimer = null; }
        if (entry.broken || entry.disposed) throw new Error('cat-file pool entry unusable');
        const cmd = `contents ${safeOid}\x00`;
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
      });
    } catch {
      disposeEntry(target, entry);
      // fall through to one-shot
    }
  }
  const r = await runGit(target, ['cat-file', '-p', safeOid]);
  return r.ok ? r.stdout : null;
}

/** Fetches object info via one-shot cat-file. */
export async function catFileInfo(target: GitTarget, oid: string): Promise<{ type: string; size: number } | null> {
  let safeOid: string;
  try {
    safeOid = assertSafeRev(oid);
  } catch {
    return null;
  }
  const r = await runGit(target, ['cat-file', '-s', safeOid]);
  if (!r.ok) return null;
  const size = Number(r.text.trim());
  const t = await runGit(target, ['cat-file', '-t', safeOid]);
  if (!t.ok) return null;
  return { type: t.text.trim(), size: Number.isFinite(size) ? size : 0 };
}

/** Resolves a rev:path or oid to its id. */
export async function revParseOid(target: GitTarget, rev: string): Promise<string | null> {
  let safeRev: string;
  try {
    safeRev = assertSafeRev(rev);
  } catch {
    return null;
  }
  const r = await runGit(target, ['rev-parse', '--verify', '--end-of-options', safeRev]);
  return r.ok ? r.text.trim() : null;
}
