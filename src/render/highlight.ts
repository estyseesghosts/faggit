/** Pure helpers for browser highlighting line splitting (also used by tests). */

/** Splits highlighted HTML into lines, closing/reopening open spans at each newline. */
export function splitHighlightedLines(htmlText: string): string[] {
  const lines: string[] = [];
  const tokenRe = /<[^>]+>|[^<]+/g;
  let cur = '';
  let open: string[] = [];
  let m: RegExpExecArray | null;
  const tagRe = /^<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>$/;
  while ((m = tokenRe.exec(htmlText)) !== null) {
    const tok = m[0];
    if (tok.startsWith('<')) {
      const tm = tagRe.exec(tok);
      if (tm) {
        if (tm[1] === '/') {
          cur += tok;
          // pop matching
          for (let i = open.length - 1; i >= 0; i--) {
            const tagName = /^<([a-zA-Z][a-zA-Z0-9-]*)/.exec(open[i]);
            if (tagName && tagName[1].toLowerCase() === tm[2].toLowerCase()) {
              open.splice(i, 1);
              break;
            }
          }
        } else if (!tok.endsWith('/>')) {
          cur += tok;
          open.push(tok);
        } else cur += tok;
      } else cur += tok;
      continue;
    }
    // text token: split on \n
    let rest = tok;
    for (;;) {
      const nl = rest.indexOf('\n');
      if (nl < 0) { cur += rest; break; }
      cur += rest.slice(0, nl);
      // close open spans
      let closing = '';
      for (let i = open.length - 1; i >= 0; i--) {
        const tagName = /^<([a-zA-Z][a-zA-Z0-9-]*)/.exec(open[i]);
        closing += `</${tagName ? tagName[1] : 'span'}>`;
      }
      lines.push(cur + closing);
      let reopen = '';
      // Reopen the full opening tags, preserving attributes (hljs classes).
      for (const tag of open) reopen += tag;
      cur = reopen;
      rest = rest.slice(nl + 1);
    }
  }
  lines.push(cur);
  return lines;
}
