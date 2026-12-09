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

/** Parses git grep -z -n --column --break --heading output.
 * NUL-separated tokens. A new file heading arrives as "filename\n<line>"
 * in one token (or a bare filename token), followed by column and text
 * tokens. Subsequent matches in the same file are bare
 * line/column/text triplets. Filenames may carry a "<rev>:" prefix.
 */
export function parseGrepZ(text: string, refPrefix?: string | null): GrepMatch[] {
  const out: GrepMatch[] = [];
  const toks = text.split('\x00');
  const stripRef = (f: string): string => (refPrefix && f.startsWith(`${refPrefix}:`) ? f.slice(refPrefix.length + 1) : f);
  let curFile = '';
  let i = 0;
  while (i < toks.length) {
    const tok = toks[i];
    if (!tok) { i++; continue; }
    const nl = tok.lastIndexOf('\n');
    const tail = nl >= 0 ? tok.slice(nl + 1) : '';
    if (nl > 0 && /^\d+$/.test(tail)) {
      curFile = stripRef(tok.slice(0, nl));
      const colTok = toks[i + 1] ?? '';
      const textTok = toks[i + 2] ?? '';
      if (/^\d+$/.test(colTok)) {
        out.push({ path: curFile, line: Number(tail), column: Number(colTok), text: textTok.replace(/\n$/, '') });
        i += 3;
      } else i++;
      continue;
    }
    if (/^\d+$/.test(tok) && curFile) {
      const colTok = toks[i + 1] ?? '';
      const textTok = toks[i + 2] ?? '';
      if (/^\d+$/.test(colTok)) {
        out.push({ path: curFile, line: Number(tok), column: Number(colTok), text: textTok.replace(/\n$/, '') });
        i += 3;
      } else i++;
      continue;
    }
    // Bare filename heading (with or without trailing newline).
    curFile = stripRef(tok.replace(/\n$/, ''));
    i++;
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
  let matches = parseGrepZ(r.text, opts.ref);
  let truncated = false;
  if (matches.length > 1000) { matches = matches.slice(0, 1000); truncated = true; }
  const files = new Set(matches.map((m) => m.path));
  if (files.size > 200) {
    matches = matches.filter((m) => files.size <= 200);
    truncated = true;
  }
  return { matches, truncated };
}
