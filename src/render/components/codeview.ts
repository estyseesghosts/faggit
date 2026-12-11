/** Code view table + embedded JSON source for browser highlighting. */
import { html, scriptJson, type Html } from '../html';

/**
 * One code-table row: optional gutter cell, line-number anchor cell, and
 * the (escaped) code cell the client highlighter fills via `data-line`.
 * Shared by the code and blame views so their markup cannot drift apart.
 */
export function codeTableRow(
  lineNo: number, text: string,
  opts: { rowClass?: string; gutter?: Html } = {},
): Html {
  return html`<tr class="${opts.rowClass ?? 'coderow'}" id="L${lineNo}">
${opts.gutter ?? ''}<td class="lineno"><a href="#L${lineNo}"
data-line-link="${lineNo}">${lineNo}</a></td>
<td class="linecode" data-line="${lineNo}">${text || ' '}</td></tr>`;
}

/** Renders lines as a table with line-number anchors. */
export function codeView(text: string, lang: string): Html {
  const lines = text.split('\n');
  // A trailing newline produces a final empty line; drop it so the
  // displayed line count matches what editors show.
  const displayLines = lines.length > 1 && lines[lines.length - 1] === ''
    ? lines.slice(0, -1)
    : lines;
  const rows = displayLines.map((line, i) => codeTableRow(i + 1, line));
  return html`<div class="codeview" data-lang="${lang}"><table class="codetable">
<thead><tr><th scope="col">Line</th><th scope="col">Code</th></tr></thead>
<tbody>${rows}</tbody></table>
<script type="application/json" id="code-src">${scriptJson({ text, lang })}</script></div>`;
}
