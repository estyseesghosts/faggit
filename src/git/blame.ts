/** Blame porcelain parsing. */
import type { Repo } from '../context';
import { assertSafeRev, runGit } from './exec';
import { targetOf } from './repo';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/** One blame line. */
export interface BlameLine {
  sha: string;
  origLine: number;
  finalLine: number;
  author: string;
  authorEmail: string;
  authorTime: number;
  summary: string;
  previous: string;
  filename: string;
  content: string;
  boundary: boolean;
}

/** Runtime guard: only a block with a sha and finite line numbers is complete. */
function isCompleteBlameLine(cur: Partial<BlameLine> | null): cur is BlameLine {
  return cur !== null && typeof cur.sha === 'string' && cur.sha.length > 0 &&
    Number.isFinite(cur.origLine) && Number.isFinite(cur.finalLine) && Number.isFinite(cur.authorTime);
}

/** Parses git blame --porcelain output. */
export function parseBlame(text: string): BlameLine[] {
  const out: BlameLine[] = [];
  const lines = text.split('\n');
  let cur: Partial<BlameLine> | null = null;
  for (const line of lines) {
    const m = /^([0-9a-f]{40,64}) (\d+) (\d+)( \d+)?$/.exec(line);
    if (m) {
      if (isCompleteBlameLine(cur)) out.push(cur);
      cur = { sha: m[1], origLine: Number(m[2]), finalLine: Number(m[3]), author: '', authorEmail: '', authorTime: 0, summary: '', previous: '', filename: '', content: '', boundary: false };
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('\t')) { cur.content = line.slice(1); continue; }
    const sp = line.indexOf(' ');
    if (sp < 0) continue;
    const key = line.slice(0, sp); const val = line.slice(sp + 1);
    switch (key) {
      case 'author': cur.author = val; break;
      case 'author-mail': cur.authorEmail = val.replace(/^<|>$/g, ''); break;
      case 'author-time': { const t = Number(val); if (Number.isFinite(t)) cur.authorTime = t; break; }
      case 'summary': cur.summary = val; break;
      case 'previous': cur.previous = val; break;
      case 'filename': cur.filename = val; break;
      case 'boundary': cur.boundary = true; break;
      default: break;
    }
  }
  if (isCompleteBlameLine(cur)) out.push(cur);
  return out;
}

/** Runs blame; for ref=null (worktree) blames working copy. */
export async function blame(repo: Repo, ref: string | null, relPath: string, ignoreRevs: boolean): Promise<BlameLine[]> {
  const args: string[] = ['blame', '--porcelain', '--line-porcelain'];
  if (ignoreRevs && repo.worktreePath) {
    const p = join(repo.worktreePath, '.git-blame-ignore-revs');
    try { await readFile(p, 'utf8'); args.push('--ignore-revs-file', '.git-blame-ignore-revs'); } catch { /* absent */ }
  }
  // Note: git blame rejects --end-of-options before the rev (verified:
  // "bad revision '<path>'"), so assertSafeRev is the protection here.
  if (ref) {
    try {
      args.push(assertSafeRev(ref));
    } catch {
      return [];
    }
  }
  args.push('--', relPath);
  const r = await runGit(targetOf(repo), args, { timeoutMs: 30000, maxBytes: 64 * 1024 * 1024 });
  if (!r.ok) return [];
  return parseBlame(r.text);
}
