/** Escaping tagged template, raw() hatch, layout. */
import type { AppState } from '../context';

/**
 * Marker for unescaped HTML.
 *
 * Trust boundary: `Raw` bypasses the escaping `html` template tag, so it
 * may only wrap markup the caller has built from trusted literals or from
 * values already escaped/sanitised for their context (see `scriptJson`,
 * `safeUrl`, and the markdown renderer). Never wrap raw user input.
 */
export class Raw {
  readonly value: string;
  constructor(value: string) { this.value = value; }
}

/** Trusted, already-safe HTML fragment. See the trust note on `Raw`. */
export type Html = Raw;

/** Marks a string as trusted HTML (own components, rendered markdown, SVG refs). */
export function raw(s: string): Raw { return new Raw(s); }

/** Escapes the five HTML-special characters for text and attribute contexts. */
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", colon: ':',
  sol: '/', Tab: '\t', NewLine: '\n', comma: ',', period: '.',
  semi: ';', lpar: '(', rpar: ')', lsqb: '[', rsqb: ']', equals: '=',
};

/**
 * Decodes HTML character references (numeric, plus the common named ones).
 * Used to inspect attribute values before scheme checks; unknown named
 * references are left untouched.
 */
export function decodeHtmlEntities(s: string): string {
  return s.replace(/&(#(?:[xX][0-9a-fA-F]+|\d+)|[a-zA-Z][a-zA-Z0-9]+);?/g, (whole, body: string) => {
    if (body.startsWith('#')) {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      try {
        return Number.isFinite(code) ? String.fromCodePoint(code) : whole;
      } catch {
        return whole;
      }
    }
    return NAMED_ENTITIES[body] ?? whole;
  });
}

/**
 * Serialises a value for embedding in a `<script type="application/json">`
 * element. `JSON.stringify` output with `<`, `>`, `&` (and the JS line
 * separators) escaped as unicode, so the payload can neither close the
 * script element nor be entity-mangled. Embed the result directly.
 */
export function scriptJson(value: unknown): Raw {
  const json = JSON.stringify(value) ?? 'null';
  const safe = json
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  return raw(safe);
}

export interface SafeUrlOptions {
  /** Schemes allowed when the URL has one. Default: http, https, mailto. */
  allowedSchemes?: Iterable<string>;
  /** Allow relative references (paths, queries, fragments). Default: true. */
  allowRelative?: boolean;
  /** Allow protocol-relative `//host` URLs. Default: false. */
  allowProtocolRelative?: boolean;
}

const DEFAULT_SCHEMES = ['http', 'https', 'mailto'];

/**
 * Returns `url` unchanged (trimmed) when its scheme is allowlisted, or
 * `'#'` otherwise. Scheme detection decodes HTML entities and ignores
 * ASCII whitespace/control characters, matching how browsers parse URLs,
 * so `java&Tab;script:` and `&#106;avascript:` cannot smuggle a scheme.
 * The result is safe to interpolate into a quoted attribute via `html`
 * (which escapes it); it does not by itself make unquoted contexts safe.
 */
function isSafeUrlOptions(v: SafeUrlOptions | Iterable<string>): v is SafeUrlOptions {
  return !Array.isArray(v) && !(Symbol.iterator in v);
}

export function safeUrl(url: string, opts: SafeUrlOptions | Iterable<string> = {}): string {
  const options: SafeUrlOptions = isSafeUrlOptions(opts) ? opts : { allowedSchemes: opts };
  const schemes = new Set(
    [...(options.allowedSchemes ?? DEFAULT_SCHEMES)].map((s) => s.replace(/:$/, '').toLowerCase()),
  );
  const trimmed = url.replace(/^[\u0000- ]+|[\u0000- ]+$/g, '');
  if (trimmed === '') return '#';
  // Browsers strip tab/CR/LF anywhere in a URL and leading C0 controls;
  // compacting for detection mirrors that rather than trusting the raw form.
  const compact = decodeHtmlEntities(trimmed).replace(/[\u0000- ]+/g, '');
  if (/^[/\\]{2}/.test(compact)) return options.allowProtocolRelative ? trimmed : '#';
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(compact)?.[1].toLowerCase();
  if (scheme) return schemes.has(scheme) ? trimmed : '#';
  return options.allowRelative === false ? '#' : trimmed;
}

/**
 * Percent-encodes a filesystem/URL path one segment at a time, preserving
 * `/` separators (and empty segments from leading/trailing slashes).
 */
export function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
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

/** Inline SVG icon referencing the sprite symbol `i-<name>`. */
export function icon(name: string, cls = ''): Raw {
  return html`<svg class="ic ${cls}" aria-hidden="true">
<use href="/_/static/icons.svg#i-${name}"></use></svg>`;
}

/** Full-page HTML shell: head, top bar, optional tabs/path bar, body, modals. */
export function layout(
  state: AppState, title: string, body: Raw | string,
  opts: { tabs?: Raw; pathbar?: Raw } = {},
): string {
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
${icon('search').value}
<input name="q" type="search" placeholder="Search repositories and code… (/)"
aria-label="Global search">
<span class="searchhint" aria-hidden="true">/</span>
<button type="submit" class="btn primary">Search</button>
</form>
<span class="topbar-actions"><button type="button" id="theme-toggle" data-theme-toggle aria-label="Toggle theme">Theme</button>
<button type="button" id="help-btn" aria-label="Keyboard shortcuts">?</button></span>
</header>
${opts.tabs ? opts.tabs.value : ''}
${opts.pathbar ? opts.pathbar.value : ''}
<main class="container">
${bodyRaw}
</main>
<footer class="footer">Local · read-only ·
<a href="/_/activity">Global activity</a> · <a href="/_/search">Search</a></footer>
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
