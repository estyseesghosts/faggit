/** Escaping tagged template, raw() hatch, layout. */
import type { AppState } from '../context';

/** Marker for unescaped HTML. */
export class Raw {
  readonly value: string;
  constructor(value: string) { this.value = value; }
}

/** Marks a string as trusted HTML (own components, rendered markdown, SVG refs). */
export function raw(s: string): Raw { return new Raw(s); }

/** Escapes HTML special chars. */
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderValue(v: unknown): string {
  if (v === null || v === undefined || v === false) return '';
  if (v instanceof Raw) return v.value;
  if (Array.isArray(v)) return v.map((x) => renderValue(x)).join('');
  return escapeHtml(String(v));
}

/** Auto-escaping template tag. */
export function html(strings: TemplateStringsArray, ...values: unknown[]): Raw {
  let out = '';
  for (let i = 0; i < strings.length; i++) {
    out += strings[i];
    if (i < values.length) out += renderValue(values[i]);
  }
  return new Raw(out);
}

/** Icon reference (SVG sprite). */
export function icon(name: string, cls = ''): Raw {
  return html`<svg class="ic ${cls}" aria-hidden="true"><use href="/_/static/icons.svg#i-${name}"></use></svg>`;
}

/** Page layout shell. */
export function layout(state: AppState, title: string, body: Raw | string, opts: { tabs?: Raw; pathbar?: Raw } = {}): string {
  const bodyRaw = body instanceof Raw ? body.value : body;
  const doc = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · gitshelf</title>
<link rel="stylesheet" href="/_/static/app.css?v=${state.staticHash}">
<link rel="stylesheet" href="/_/static/hljs.css?v=${state.staticHash}">
</head>
<body>
<header class="topbar">
<a class="brand" href="/">${icon('repo').value} gitshelf</a>
<form class="globalsearch" action="/_/search" method="get" role="search">
<input name="q" type="search" placeholder="Search repositories and code…  ( / )" aria-label="Global search">
<button type="submit">Search</button>
</form>
<button type="button" id="theme-toggle" data-theme-toggle aria-label="Toggle theme">Theme</button>
<button type="button" id="help-btn" aria-label="Keyboard shortcuts">?</button>
</header>
${opts.tabs ? opts.tabs.value : ''}
${opts.pathbar ? opts.pathbar.value : ''}
<main class="container">
${bodyRaw}
</main>
<footer class="footer">Local · read-only · <a href="/_/activity">Global activity</a> · <a href="/_/search">Search</a></footer>
<div id="help-modal" class="modal" hidden>
<div class="modal-box">
<h2>Keyboard shortcuts</h2>
<dl>
<dt>t</dt><dd>File finder</dd>
<dt>y</dt><dd>Permalink to current commit</dd>
<dt>p</dt><dd>Copy absolute disk path</dd>
<dt>Shift+P</dt><dd>Copy repository path</dd>
<dt>b</dt><dd>Blame</dd>
<dt>/</dt><dd>Focus search</dd>
<dt>g c</dt><dd>Code</dd>
<dt>g h</dt><dd>History (commits)</dd>
<dt>g b</dt><dd>Branches</dd>
<dt>?</dt><dd>This help</dd>
</dl>
<div class="modal-actions"><button type="button" data-close-help>Close</button></div>
</div>
</div>
<div id="finder-modal" class="modal" hidden>
<div class="modal-box">
<input id="finder-input" type="search" placeholder="Go to file… (fuzzy)" aria-label="File finder">
<ul id="finder-results"></ul>
</div>
</div>
<div id="copy-toast" class="toast" hidden>Copied</div>
<script src="/_/static/hljs.js?v=${state.staticHash}"></script>
<script src="/_/static/app.js?v=${state.staticHash}" defer></script>
</body>
</html>`;
  return doc;
}
