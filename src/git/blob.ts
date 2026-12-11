/** Blob reading, binary/LFS detection, disk-state, object location. */
import { lstat } from 'node:fs/promises';

/** Stat result type (node:fs/promises has no exported `Stats` member). */
type FileStat = Awaited<ReturnType<typeof lstat>>;
import { join } from 'node:path';
import type { Repo } from '../context';
import { runGit } from './exec';
import { targetOf, pathExists } from './repo';
import { catFileContents, revParseOid } from './catfile';

/** LFS pointer fields. */
export interface LfsPointer { oid: string; size: number; raw: string; }

/** Detects an LFS pointer at blob start. */
export function parseLfsPointer(bytes: Uint8Array): LfsPointer | null {
  const head = new TextDecoder().decode(bytes.slice(0, 1024));
  if (!head.startsWith('version https://git-lfs.github.com/spec/v1')) return null;
  const oidM = /^oid sha256:([0-9a-f]+)/m.exec(head);
  const sizeM = /^size (\d+)/m.exec(head);
  return { oid: oidM ? oidM[1] : '', size: sizeM ? Number(sizeM[1]) : 0, raw: head };
}

/** True if bytes look binary (NUL in first 8 KiB). */
export function isBinary(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 8192);
  for (let i = 0; i < n; i++) if (bytes[i] === 0) return true;
  return false;
}

/** Reads blob contents by oid. */
export async function readBlobByOid(repo: Repo, oid: string): Promise<Uint8Array | null> {
  return catFileContents(targetOf(repo), oid);
}

/** Reads blob at ref:path via rev-parse + cat-file. */
export async function readBlobAt(repo: Repo, ref: string, path: string): Promise<Uint8Array | null> {
  const oid = await blobOidAt(repo, ref, path);
  if (!oid) return null;
  return readBlobByOid(repo, oid);
}

/** Blob oid at ref:path. */
export async function blobOidAt(repo: Repo, ref: string, path: string): Promise<string | null> {
  return revParseOid(targetOf(repo), `${ref}:${path}`);
}

/** Local LFS object path if present. */
export function lfsObjectPath(repo: Repo, oid: string): string {
  return join(repo.commonDir, 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4), oid);
}

/** Object location description (§8.3). */
export async function objectLocation(repo: Repo, oid: string): Promise<string> {
  if (!/^[0-9a-f]{4,64}$/.test(oid)) return 'unknown';
  const p = join(repo.commonDir, 'objects', oid.slice(0, 2), oid.slice(2));
  if (await pathExists(p)) return `loose: ${p}`;
  return 'packed';
}

/** Display/decoded text result. */
export interface DecodedText { text: string; note: string; }

/** Decodes bytes as UTF-8, UTF-16 BOM, or Latin-1. */
export function decodeText(bytes: Uint8Array): DecodedText {
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: new TextDecoder('utf-16le').decode(bytes), note: 'decoded as UTF-16' };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { text: new TextDecoder('utf-16be').decode(bytes), note: 'decoded as UTF-16' };
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { text, note: '' };
  } catch {
    return { text: new TextDecoder('latin1').decode(bytes), note: 'decoded as Latin-1' };
  }
}

/** Disk-state badge state for a path at a ref. */
export type DiskState =
  | 'clean' | 'modified' | 'staged' | 'staged+modified' | 'untracked'
  | 'ignored' | 'deleted (still in HEAD)' | 'conflicted' | 'not on disk'
  | 'identical on disk' | 'differs on disk' | 'exists on disk';

/**
 * Computes disk state (no badge for bare: caller checks).
 * `isDir` is the caller's tree-entry hint; it is honoured so directories
 * never reach hash-object, but lstat remains authoritative when they
 * disagree. Kept in the signature for existing callers.
 */
export async function diskState(repo: Repo, blobOid: string | null, relPath: string, isDir: boolean): Promise<DiskState> {
  if (!repo.worktreePath) return 'not on disk';
  const abs = join(repo.worktreePath, relPath);
  let st: FileStat;
  try { st = await lstat(abs); } catch { return 'not on disk'; }
  if (isDir || st.isDirectory()) return 'exists on disk';
  if (!st.isFile()) return 'exists on disk';
  if (blobOid) {
    const r = await runGit(targetOf(repo), ['hash-object', '--', abs]);
    if (r.ok) return r.text.trim() === blobOid ? 'identical on disk' : 'differs on disk';
  }
  return 'exists on disk';
}

/** Content-type for raw serving by extension. */
export function rawContentType(path: string): string {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  const map: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon', bmp: 'image/bmp',
    svg: 'image/svg+xml', pdf: 'application/pdf',
  };
  return map[ext] ?? 'text/plain; charset=utf-8';
}
