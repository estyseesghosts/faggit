/** git grep parsing. */
import type { Repo } from '../context';
import { assertSafeRev, runGit } from './exec';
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
 *
 * Real git output (verified against a scratch repo) is a NUL-token stream
 * with stateful roles: a heading token "rev:file\n<firstLine>", then a
 * column token, then a text token that embeds the *next* line number
 * ("<text>\n<line>") or the next file's break+heading
 * ("<text>\n\nrev:file\n<line>") after the matched line's own newline.
 * The looser synthetic grammar (bare filename heading, then separate
 * line/column/text tokens) is also accepted for compatibility.
 * Filenames may carry a "<rev>:" prefix. A malformed triplet drops to a
 * resync state instead of cascading into wrong-file attribution.
 */
export function parseGrepZ(text: string, refPrefix?: string | null): GrepMatch[] {
  const out: GrepMatch[] = [];
  const toks = text.split('\x00');
  const stripRef = (f: string): string => (refPrefix && f.startsWith(`${refPrefix}:`) ? f.slice(refPrefix.length + 1) : f);
  const isNum = (s: string | undefined): boolean => s !== undefined && /^\d+$/.test(s);
  // Splits a heading token "file\n<line>" (line from the last '\n', so
  // filenames containing newlines work); null when there is no line tail.
  const asHeadingLine = (tok: string): { file: string; line: number } | null => {
    const nl = tok.lastIndexOf('\n');
    if (nl <= 0) return null;
    const tail = tok.slice(nl + 1);
    if (!/^\d+$/.test(tail)) return null;
    return { file: stripRef(tok.slice(0, nl)), line: Number(tail) };
  };
  let curFile = '';
  let pendingLine: number | null = null;
  let col = 0;
  let expect: 'start' | 'col' | 'text' = 'start';
  let i = 0;
  while (i < toks.length) {
    const tok = toks[i];
    if (expect === 'col') {
      if (isNum(tok)) {
        col = Number(tok);
        expect = 'text';
      } else {
        // Bad column token: abandon this triplet (and the file attribution
        // derived from its heading) and resync at the next heading rather
        // than reinterpreting stray tokens as a filename.
        curFile = '';
        pendingLine = null;
        expect = 'start';
      }
      i++;
      continue;
    }
    if (expect === 'text') {
      if (tok === '') { pendingLine = null; expect = 'start'; i++; continue; }
      const s = tok.indexOf('\n');
      const lineText = s >= 0 ? tok.slice(0, s) : tok;
      const rest = s >= 0 ? tok.slice(s + 1) : '';
      if (curFile && pendingLine !== null) {
        out.push({ path: curFile, line: pendingLine, column: col, text: lineText });
      }
      pendingLine = null;
      if (/^\d+$/.test(rest)) {
        // Embedded next line number in the same file: a column follows.
        pendingLine = Number(rest);
        expect = 'col';
      } else if (rest.startsWith('\n')) {
        // Break separator + next file heading embedded in this token.
        const heading = asHeadingLine(rest.slice(1));
        if (heading) {
          curFile = heading.file;
          pendingLine = heading.line;
          expect = 'col';
        } else {
          curFile = stripRef(rest.slice(1).replace(/\n$/, ''));
          expect = 'start';
        }
      } else {
        expect = 'start';
      }
      i++;
      continue;
    }
    // expect === 'start': heading, bare heading, or a bare line number.
    if (!tok) { i++; continue; }
    // --break separates file groups with a blank line, arriving as one
    // leading '\n' on the heading token; strip exactly that separator.
    const ht = tok.startsWith('\n') ? tok.slice(1) : tok;
    if (!ht) { i++; continue; }
    const heading = asHeadingLine(ht);
    if (heading) {
      curFile = heading.file;
      pendingLine = heading.line;
      expect = 'col';
      i++;
      continue;
    }
    if (/^\d+$/.test(ht) && curFile && pendingLine === null) {
      pendingLine = Number(ht);
      expect = 'col';
      i++;
      continue;
    }
    // Bare filename heading: only accept it when the next two tokens look
    // like a line/column pair, otherwise this token is debris from a bad
    // triplet and must not overwrite curFile.
    if (isNum(toks[i + 1]) && isNum(toks[i + 2])) {
      curFile = stripRef(ht.replace(/\n$/, ''));
    }
    i++;
  }
  return out;
}

/** Runs repo search with caps via exec limits. */
export async function runGrep(repo: Repo, opts: GrepOptions): Promise<{ matches: GrepMatch[]; truncated: boolean }> {
  // Pattern is attached to -e so a query starting with '-' cannot be
  // mistaken for a flag by git or by the exec denylist.
  const args: string[] = ['grep', '-z', '-n', '--column', '-I', '--break', '--heading', `-e${opts.query}`];
  if (opts.caseInsensitive) args.push('-i');
  if (opts.regex) args.push('-E'); else args.push('-F');
  if (opts.word) args.push('-w');
  args.push('--max-count=50');
  if (opts.untracked) args.push('--untracked');
  if (opts.ref) {
    let safeRef: string;
    try {
      safeRef = assertSafeRev(opts.ref);
    } catch {
      return { matches: [], truncated: false };
    }
    args.push('--end-of-options', safeRef);
  }
  args.push('--');
  if (opts.path) args.push(opts.path);
  const r = await runGit(targetOf(repo), args, { timeoutMs: opts.timeoutMs ?? 5000, maxBytes: opts.maxBytes ?? 16 * 1024 * 1024 });
  let truncated = r.truncated || r.timedOut;
  if (!r.ok && !r.text) return { matches: [], truncated };
  const all = parseGrepZ(r.text, opts.ref);
  const matches: GrepMatch[] = [];
  const seenFiles = new Set<string>();
  for (const m of all) {
    if (matches.length >= 1000) { truncated = true; break; }
    if (!seenFiles.has(m.path)) {
      if (seenFiles.size >= 200) { truncated = true; break; }
      seenFiles.add(m.path);
    }
    matches.push(m);
  }
  return { matches, truncated };
}
