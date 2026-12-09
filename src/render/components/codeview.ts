/** Code view table + embedded JSON source for browser highlighting. */
import { html, raw, escapeHtml } from '../html';

/** Renders lines as a table with line-number anchors. */
export function codeView(text: string, lang: string): ReturnType<typeof html> {
  const lines = text.split('\n');
  // Trailing newline produces a final empty line; keep it trimmed for display count parity with editors.
  const displayLines = lines.length > 1 && lines[lines.length - 1] === '' ? lines.slice(0, -1) : lines;
  const rows = displayLines.map((line, i) => {
    const n = i + 1;
    return raw(`<tr class="coderow" id="L${n}"><td class="lineno"><a href="#L${n}" data-line-link="${n}">${n}</a></td><td class="linecode" data-line="${n}">${escapeHtml(line) || ' '}</td></tr>`);
  });
  // Script-JSON payload: never HTML-escape (script data is not entity-decoded); encode < as \u003c instead.
  // Script-JSON payload: do not HTML-escape (script data is not entity-decoded); encode '<' as \u003c.
  const json = JSON.stringify({ text, lang }).replace(/</g, '\u003c');
  return html`<div class="codeview" data-lang="${lang}"><table class="codetable"><tbody>${rows}</tbody></table><script type="application/json" id="code-src">${raw(json)}</script></div>`;
}
