/** Markdown rendering with marked + sanitizing post-pass. */
import { marked } from 'marked';

/** Rewrite callback for relative links/images. */
export type RewriteFn = (url: string, isImage: boolean) => string;

/** Strips dangerous tags/attrs/URLs (defence in depth; CSP also applies). */
export function sanitizeMarkdownHtml(htmlText: string): string {
  let out = htmlText;
  out = out.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '');
  out = out.replace(/<iframe\b[^>]*>[\s\S]*?<\/iframe\s*>/gi, '');
  out = out.replace(/<object\b[^>]*>[\s\S]*?<\/object\s*>/gi, '');
  out = out.replace(/<\/?(script|iframe|object|embed|form|base|title)\b[^>]*>/gi, '');
  out = out.replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  out = out.replace(/\s(href|src|xlink:href)\s*=\s*"(javascript:[^"]*)"/gi, ' $1="#"');
  out = out.replace(/\s(href|src|xlink:href)\s*=\s*'(javascript:[^']*)'/gi, " $1='#'");
  out = out.replace(/\s(href|src)\s*=\s*(javascript:[^\s>]+)/gi, ' $1="#"');
  out = out.replace(/style\s*=\s*("[^"]*expression[^"]*"|'[^']*expression[^']*')/gi, '');
  return out;
}

function isRelativeUrl(url: string): boolean {
  return !(/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith('//') || url.startsWith('#') || url.startsWith('/'));
}

/** Renders markdown to sanitized HTML, rewriting relative links/images. */
export function renderMarkdown(md: string, rewrite?: RewriteFn): string {
  marked.setOptions({ gfm: true, breaks: false });
  const rendered = marked.parse(md, { async: false }) as string;
  let out = sanitizeMarkdownHtml(rendered);
  if (rewrite) {
    out = out.replace(/\s(href|src)="([^"]*)"/g, (whole, attr: string, url: string) => {
      if (!isRelativeUrl(url)) return whole;
      const nv = rewrite(decodeURIComponent(url), attr === 'src');
      return ` ${attr}="${nv.replace(/"/g, '&quot;')}"`;
    });
  }
  return out;
}
