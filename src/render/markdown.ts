/**
 * Markdown rendering for untrusted text (READMEs, commit and tag messages).
 *
 * Trust model: the input is attacker-controlled and the output is served
 * as HTML to other viewers, so nothing in the input may become live markup.
 * Raw HTML tokens from marked are escaped (shown as text, including benign
 * constructs like `<b>`), links/images go through a URL-scheme allowlist,
 * and `sanitizeMarkdownHtml` re-checks the generated HTML against a tag /
 * attribute allowlist as defence in depth. The page CSP also applies, but
 * it is a backstop, not the sanitiser.
 */
import { Marked } from 'marked';
import { decodeHtmlEntities, escapeHtml, safeUrl } from './html';

/** Callback rewriting a relative link/image target to its serving URL. */
export type RewriteFn = (url: string, isImage: boolean) => string;

/** Tags whose content is dropped together with the tag. */
const DROP_WITH_CONTENT = new Set([
  'script', 'style', 'iframe', 'object', 'svg', 'math', 'form', 'textarea',
  'title', 'head', 'noscript', 'template', 'video', 'audio', 'select',
  'button', 'canvas', 'frame', 'frameset', 'noembed', 'noframes', 'xmp',
  'plaintext',
]);

/** Void tags dropped on their own (no content to skip). */
const DROP_VOID = new Set(['meta', 'link', 'base', 'embed', 'param', 'source', 'track']);

/** Allowed tags and their allowed attributes (everything else is dropped). */
const ALLOWED_ATTRS: Record<string, readonly string[]> = {
  a: ['href', 'title'],
  abbr: ['title'],
  b: [], i: [], em: [], strong: [], s: [], del: [], sub: [], sup: [],
  small: [], kbd: [], mark: [],
  p: [], blockquote: [], ul: [], ol: ['start'], li: [], dl: [], dt: [], dd: [],
  h1: ['id'], h2: ['id'], h3: ['id'], h4: ['id'], h5: ['id'], h6: ['id'],
  pre: ['class'], code: ['class'], span: ['class', 'id'],
  div: ['class', 'id'], section: ['class', 'id'], article: ['class', 'id'],
  figure: ['class', 'id'], figcaption: ['class', 'id'],
  details: ['class', 'id', 'open'], summary: ['class', 'id'],
  table: ['class', 'id'], thead: [], tbody: [], tfoot: [], tr: [],
  th: ['colspan', 'rowspan', 'align'], td: ['colspan', 'rowspan', 'align'],
  img: ['src', 'alt', 'title', 'width', 'height'],
  input: ['type', 'checked', 'disabled'],
  br: [], hr: [],
};

const BOOLEAN_ATTRS = new Set(['checked', 'disabled', 'open']);
const NUMERIC_ATTRS = new Set(['colspan', 'rowspan', 'start', 'width', 'height']);
const URL_ATTRS = new Set(['href', 'src']);

interface ParsedAttr { name: string; value: string | null }

/** Parses the attribute text of a tag into name/value pairs (null = bare). */
function parseAttrs(inner: string): ParsedAttr[] {
  const attrs: ParsedAttr[] = [];
  const attrRe = /([^\s"'=<>`/]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s"'=<>`]+))?/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(inner)) !== null) {
    let value: string | null = m[2] ?? null;
    if (value !== null && value.length >= 2 &&
        ((value[0] === '"' && value.endsWith('"')) ||
         (value[0] === "'" && value.endsWith("'")))) {
      value = value.slice(1, -1);
    }
    attrs.push({ name: m[1].toLowerCase(), value });
  }
  return attrs;
}

/** Rebuilds an allowed tag keeping only allowlisted, sanitised attributes. */
function rebuildTag(name: string, attrs: ParsedAttr[]): string | null {
  const allowed = ALLOWED_ATTRS[name];
  if (!allowed) return null;
  if (name === 'input') {
    const type = attrs.find((a) => a.name === 'type')?.value;
    if (type !== 'checkbox') return null;
  }
  let out = `<${name}`;
  for (const attr of attrs) {
    if (!allowed.includes(attr.name)) continue;
    if (BOOLEAN_ATTRS.has(attr.name)) { out += ` ${attr.name}`; continue; }
    if (attr.value === null) continue;
    const decoded = decodeHtmlEntities(attr.value);
    if (URL_ATTRS.has(attr.name)) {
      out += ` ${attr.name}="${escapeHtml(safeUrl(decoded))}"`;
    } else if (NUMERIC_ATTRS.has(attr.name)) {
      if (/^\d+$/.test(decoded.trim())) out += ` ${attr.name}="${decoded.trim()}"`;
    } else if (attr.name === 'align') {
      const v = decoded.trim().toLowerCase();
      if (['left', 'right', 'center', 'justify'].includes(v)) {
        out += ` align="${v}"`;
      }
    } else {
      out += ` ${attr.name}="${escapeHtml(decoded)}"`;
    }
  }
  return `${out}>`;
}

/**
 * Allowlist-sanitises an HTML string: only known-safe tags with vetted
 * attributes survive; dangerous tags are dropped with their content,
 * other unknown tags are escaped to text, and URL attributes are
 * scheme-checked. Defence in depth behind the marked renderer overrides.
 */
export function sanitizeMarkdownHtml(htmlText: string): string {
  let out = '';
  let i = 0;
  while (i < htmlText.length) {
    const lt = htmlText.indexOf('<', i);
    if (lt < 0) { out += htmlText.slice(i); break; }
    out += htmlText.slice(i, lt);
    i = lt;
    if (htmlText.startsWith('<!--', i)) {
      const end = htmlText.indexOf('-->', i + 4);
      i = end < 0 ? htmlText.length : end + 3;
      continue;
    }
    const nameMatch = /^<(\/?)([a-zA-Z][a-zA-Z0-9-]*)/.exec(htmlText.slice(i));
    if (!nameMatch) {
      if (htmlText[i + 1] === '!' || htmlText[i + 1] === '?') {
        const end = htmlText.indexOf('>', i + 2);
        i = end < 0 ? htmlText.length : end + 1;
      } else {
        out += '&lt;';
        i += 1;
      }
      continue;
    }
    const closing = nameMatch[1] === '/';
    const name = nameMatch[2].toLowerCase();
    // Find the tag end, respecting quoted attribute values.
    let j = i + nameMatch[0].length;
    let quote = '';
    let lastOutside = '';
    while (j < htmlText.length) {
      const ch = htmlText[j];
      if (quote) { if (ch === quote) quote = ''; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '>') break;
      else if (ch.trim() !== '') lastOutside = ch;
      j++;
    }
    if (j >= htmlText.length) { out += escapeHtml(htmlText.slice(i)); break; }
    const tagText = htmlText.slice(i, j + 1);
    const selfClosing = !closing && lastOutside === '/';
    const inner = htmlText.slice(i + nameMatch[0].length, selfClosing ? j - 1 : j);
    i = j + 1;
    if (closing) {
      if (ALLOWED_ATTRS[name]) out += `</${name}>`;
      else if (!DROP_WITH_CONTENT.has(name) && !DROP_VOID.has(name)) {
        out += escapeHtml(tagText);
      }
      continue;
    }
    if (DROP_WITH_CONTENT.has(name)) {
      if (!selfClosing) i = skipElementContent(htmlText, i, name);
      continue;
    }
    if (DROP_VOID.has(name)) continue;
    const rebuilt = rebuildTag(name, parseAttrs(inner));
    out += rebuilt ?? escapeHtml(tagText);
  }
  return out;
}

/** Skips past the matching close tag for a dropped element (nesting-aware). */
function skipElementContent(s: string, from: number, name: string): number {
  const re = new RegExp(`</?${name}(?=[\\s/>])[^>]*>`, 'gi');
  re.lastIndex = from;
  let depth = 1;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    if (m[0].startsWith('</')) {
      depth--;
      if (depth === 0) return m.index + m[0].length;
    } else if (!m[0].endsWith('/>')) {
      depth++;
    }
  }
  return s.length;
}

/** Scheme of a URL after entity decoding and control-stripping, or null. */
function schemeOf(url: string): string | null {
  const compact = decodeHtmlEntities(url).replace(/[\u0000- ]+/g, '');
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(compact);
  return m ? m[1].toLowerCase() : null;
}

function isRelativeUrl(url: string): boolean {
  return !schemeOf(url) && !url.startsWith('//') &&
    !url.startsWith('#') && !url.startsWith('/');
}

/**
 * Resolves a marked link/image target: allowlisted schemes pass, relative
 * targets go through the rewrite callback (percent-decoded when possible,
 * raw otherwise since malformed `%` escapes must not throw), and anything
 * else becomes `'#'`.
 */
function resolveUrl(rawHref: string, isImage: boolean, rewrite?: RewriteFn): string {
  if (schemeOf(rawHref)) return safeUrl(rawHref);
  if (isRelativeUrl(rawHref) && rewrite) {
    let decoded = rawHref;
    try {
      decoded = decodeURIComponent(rawHref);
    } catch {
      decoded = rawHref; // e.g. "100%.md" is not valid percent-encoding.
    }
    return safeUrl(rewrite(decoded, isImage));
  }
  return safeUrl(rawHref);
}

/**
 * Creates a marked parser with raw HTML escaped and link/image URLs
 * scheme-allowlisted. A fresh instance per call keeps configuration
 * (the rewrite callback) out of the shared global marked singleton.
 */
function createParser(rewrite?: RewriteFn): Marked {
  const parser = new Marked({ gfm: true, breaks: false });
  parser.use({
    renderer: {
      html: (text: string): string => escapeHtml(text),
      link: (href: string, title: string | null | undefined, text: string): string => {
        const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
        const url = resolveUrl(href, false, rewrite);
        return `<a href="${escapeHtml(url)}"${titleAttr}>${text}</a>`;
      },
      image: (href: string, title: string | null | undefined, text: string): string => {
        const url = resolveUrl(href, true, rewrite);
        const alt = escapeHtml(text.replace(/<[^>]*>/g, ''));
        if (url === '#') return alt;
        const titleAttr = title ? ` title="${escapeHtml(title)}"` : '';
        return `<img src="${escapeHtml(url)}" alt="${alt}"${titleAttr}>`;
      },
    },
  });
  return parser;
}

/** Renders markdown to sanitised HTML, rewriting relative links/images. */
export function renderMarkdown(md: string, rewrite?: RewriteFn): string {
  const rendered = createParser(rewrite).parse(md, { async: false }) as string;
  return sanitizeMarkdownHtml(rendered);
}
