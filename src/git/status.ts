/** git status --porcelain=v2 -z parsing. */
import type { Repo } from '../context';
import { runGit } from './exec';
import { targetOf } from './repo';

/** One status entry. */
export interface StatusEntry {
  path: string;
  origPath: string;
  x: string;
  y: string;
  state: string;
  kind: 'tracked' | 'untracked' | 'ignored' | 'conflicted';
}

/** Parses porcelain v2 -z output. */
export function parseStatusV2(text: string): StatusEntry[] {
  const out: StatusEntry[] = [];
  const toks = text.split('\x00');
  let i = 0;
  while (i < toks.length) {
    const tok = toks[i];
    if (!tok) { i++; continue; }
    if (tok.startsWith('1 ')) {
      const parts = tok.split(' ');
      if (parts.length < 3) { i++; continue; }
      const xy = parts[1] ?? '..';
      // Real v2 lines carry 8 fields before the path (which may contain
      // spaces). Fall back to the last field for abbreviated fixtures.
      const path = parts.slice(8).join(' ') || (parts[parts.length - 1] ?? '');
      if (!path) { i++; continue; }
      out.push({ path, origPath: path, x: xy[0] ?? '.', y: xy[1] ?? '.', state: stateLabel(xy[0] ?? '.', xy[1] ?? '.'), kind: 'tracked' });
      i++;
    } else if (tok.startsWith('2 ')) {
      const parts = tok.split(' ');
      if (parts.length < 3) { i += 2; continue; }
      const xy = parts[1] ?? '..';
      const path = parts.slice(9).join(' ') || (parts[parts.length - 1] ?? '');
      const orig = toks[i + 1] || path;
      if (!path) { i += 2; continue; }
      out.push({ path, origPath: orig, x: xy[0] ?? '.', y: xy[1] ?? '.', state: stateLabel(xy[0] ?? '.', xy[1] ?? '.'), kind: 'tracked' });
      i += 2;
    } else if (tok.startsWith('u ')) {
      const parts = tok.split(' ');
      if (parts.length < 3) { i++; continue; }
      const xy = parts[1] ?? 'UU';
      const path = parts.slice(10).join(' ') || (parts[parts.length - 1] ?? '');
      if (!path) { i++; continue; }
      out.push({ path, origPath: path, x: xy[0] ?? 'U', y: xy[1] ?? 'U', state: 'conflicted', kind: 'conflicted' });
      i++;
    } else if (tok.startsWith('? ')) {
      const path = tok.slice(2);
      if (path) out.push({ path, origPath: path, x: '?', y: '?', state: 'untracked', kind: 'untracked' });
      i++;
    } else if (tok.startsWith('! ')) {
      const path = tok.slice(2);
      if (path) out.push({ path, origPath: path, x: '!', y: '!', state: 'ignored', kind: 'ignored' });
      i++;
    } else if (tok.startsWith('#')) {
      i++;
    } else i++;
  }
  return out;
}

function stateLabel(x: string, y: string): string {
  const staged = x !== '.' && x !== '?' && x !== '!';
  const modified = y !== '.';
  if (staged && modified) return 'staged+modified';
  if (staged) return 'staged';
  if (modified) return y === 'D' ? 'deleted (still in HEAD)' : 'modified';
  return 'clean';
}

/** Working tree status (empty for bare). */
export async function getStatus(repo: Repo): Promise<StatusEntry[]> {
  if (repo.isBare || !repo.worktreePath) return [];
  const r = await runGit(targetOf(repo), ['status', '--porcelain=v2', '-z', '--untracked-files=all']);
  if (!r.ok) return [];
  return parseStatusV2(r.text);
}

/** Looks up state for a path in status entries. */
export function statusForPath(entries: StatusEntry[], path: string): string | null {
  const e = entries.find((s) => s.path === path);
  return e ? e.state : null;
}
