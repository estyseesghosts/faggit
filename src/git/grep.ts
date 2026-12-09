/** git grep parsing. */
import type { Repo } from '../context';
import { runGit } from './exec';
import { targetOf } from './repo';

/** One grep match. */
export interface GrepMatch { path: string; line: number; column: number; text: string; }

/** Options for repo search. */
export interface GrepOptions {
  query: string;
  ref: string | null;
  path?: string;
  caseInsensitive?: boolean;
  regex?: boolean;
  word?: boolean;
  untracked?: boolean;
  timeoutMs?: number;
  maxBytes?: number;
}

/** Parses git grep -z -n output (records: file NUL line:col:text NUL ...). */
export function parseGrepZ(text: string): GrepMatch[] {
  const out: GrepMatch[] = [];
  const toks = text.split('\x00');
  // With --break/--heading -z: file\0line:col:text\0line:col:text\0file2...
  // Without heading: file\0line:... is ambiguous. We call with heading and
  // detect a bare token without colon as a new file heading.
  let curFile = '';
  for (const tokRaw of toks) {
    const tok = tokRaw.replace(/^\n+/, '');
    if (!tok) continue;
    const m = /^(\d+):(\d+):(.*)$/s.exec(tok);
    if (m) {
      out.push({ path: curFile, line: Number(m[1]), column: Number(m[2]), text: m[3] });
    } else if (!tok.includes(':') || /^[^\d]/.test(tok)) {
      // Could be a filename heading (no line prefix).
      if (!/^\d/.test(tok)) curFile = tok;
    }
  }
  return out;
}

/** Runs repo search with caps via exec limits. */
export async function runGrep(repo: Repo, opts: GrepOptions): Promise<{ matches: GrepMatch[]; truncated: boolean }> {
  const args: string[] = ['grep', '-z', '-n', '--column', '-I', '--break', '--heading', '-e', opts.query];
  if (opts.caseInsensitive) args.push('-i');
  if (opts.regex) args.push('-E'); else args.push('-F');
  if (opts.word) args.push('-w');
  args.push('--max-count=50');
  if (opts.untracked) args.push('--untracked');
  if (opts.ref) args.push(opts.ref);
  args.push('--');
  if (opts.path) args.push(opts.path);
  void opts.maxBytes;
  const r = await runGit(targetOf(repo), args, { timeoutMs: opts.timeoutMs ?? 5000, maxBytes: 16 * 1024 * 1024 });
  if (!r.ok && !r.text) return { matches: [], truncated: false };
  let matches = parseGrepZ(r.text.replace(/\x00\x00/g, '\x00'));
  let truncated = false;
  if (matches.length > 1000) { matches = matches.slice(0, 1000); truncated = true; }
  const files = new Set(matches.map((m) => m.path));
  if (files.size > 200) {
    matches = matches.filter((m) => files.size <= 200);
    truncated = true;
  }
  return { matches, truncated };
}
