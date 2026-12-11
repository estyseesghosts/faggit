/** Response helpers: html/json/raw/stream, ETag, errors. */
import { withSecurity, HTML_CSP, RAW_CSP } from './security';
import { escapeHtml } from '../render/html';

/** HTML response. */
export function htmlResponse(body: string, status = 200, extraHeaders: Record<string, string> = {}): Response {
  const headers: Record<string, string> = { 'Content-Type': 'text/html; charset=utf-8', ...extraHeaders };
  return withSecurity(new Response(body, { status, headers }), HTML_CSP);
}

/** Weak comparison of an If-None-Match header value against an ETag. */
export function etagMatches(headerValue: string | null, etag: string): boolean {
  if (!headerValue) return false;
  return headerValue.split(',').some((part) => {
    const candidate = part.trim();
    return candidate === '*' || candidate.replace(/^W\//, '') === etag.replace(/^W\//, '');
  });
}

function ifNoneMatch(req: Request | undefined, etag: string): boolean {
  return req !== undefined && etagMatches(req.headers.get('if-none-match'), etag);
}

/** JSON response with ETag support. */
export function jsonResponse(data: unknown, req?: Request, etag?: string): Response {
  const body = JSON.stringify(data);
  const headers: Record<string, string> = { 'Content-Type': 'application/json; charset=utf-8' };
  if (etag) {
    headers['ETag'] = etag;
    if (ifNoneMatch(req, etag)) {
      return withSecurity(new Response(null, { status: 304, headers }), HTML_CSP);
    }
  }
  return withSecurity(new Response(body, { headers }), HTML_CSP);
}

/** Raw file response (sandbox CSP, content-type by caller). */
export type RawBody = Uint8Array | ReadableStream<Uint8Array> | string | ArrayBuffer;

/** BodyInit-compatible conversion (Uint8Array streams are accepted by Response at runtime). */
function toBodyInit(body: RawBody): BodyInit {
  return body as BodyInit;
}

/** Basename safe for a quoted header value: no separators, quotes, or controls (incl. CRLF). */
function safeDownloadName(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? '';
  const cleaned = base.replace(/[\u0000-\u001f\u007f"]/g, '').trim();
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? 'download' : cleaned;
}

/** RFC 5987 Content-Disposition: ASCII fallback plus UTF-8 filename*. */
function contentDisposition(filename: string): string {
  const safe = safeDownloadName(filename);
  const fallback = safe.replace(/[^\x20-\x7e]/g, '_');
  const encoded = encodeURIComponent(safe).replace(/['()*]/g, (ch) => '%'
    + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

export function rawResponse(body: RawBody, contentType: string, opts: { etag?: string; cacheControl?: string; download?: boolean; filename?: string; req?: Request } = {}): Response {
  const headers: Record<string, string> = { 'Content-Type': contentType, 'Cache-Control': opts.cacheControl ?? 'no-cache' };
  if (opts.etag) headers['ETag'] = opts.etag;
  if (opts.download && opts.filename) headers['Content-Disposition'] = contentDisposition(opts.filename);
  else if (opts.download) headers['Content-Disposition'] = 'attachment';
  if (opts.etag && ifNoneMatch(opts.req, opts.etag)) {
    // The body will never be read; cancel a stream body so its source
    // (e.g. an open file handle) is released instead of leaking to GC.
    if (body instanceof ReadableStream) void body.cancel().catch(() => undefined);
    return withSecurity(new Response(null, { status: 304, headers }), RAW_CSP);
  }
  return withSecurity(new Response(toBodyInit(body), { headers }), RAW_CSP);
}

/** Streamed response (archive/search). */
export function streamResponse(stream: ReadableStream<Uint8Array>, contentType: string, extra: Record<string, string> = {}): Response {
  return withSecurity(new Response(stream, { headers: { 'Content-Type': contentType, ...extra } }), HTML_CSP);
}

/** Simple error page. */
export function errorPage(title: string, message: string, status: number): Response {
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)} · gitshelf</title><link rel="stylesheet" href="/_/static/app.css"></head><body><main class="container"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p><p><a href="/">Home</a></p></main></body></html>`;
  return htmlResponse(body, status);
}

/** Not found error. */
export function notFound(message = 'Not found'): Response {
  return errorPage('404 Not found', message, 404);
}

/**
 * Same-origin relative redirect targets only. Rejects protocol-relative
 * (`//`, `/\\`, leading `\`), absolute-scheme (`https:`, `javascript:`),
 * whitespace-trimmed, backslash-bearing, and control-bearing values, all
 * of which browsers could interpret as leaving this origin (or smuggle a
 * CRLF-split header).
 */
export function isSafeRelativeRedirect(location: string): boolean {
  if (location === '' || location !== location.trim()) return false;
  if (/[\u0000-\u001f\u007f\\]/.test(location)) return false;
  if (location.startsWith('//')) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(location)) return false;
  return true;
}

/** The location if it is a safe relative redirect, else the home page. */
export function safeRedirectTarget(location: string | null | undefined): string {
  return location !== null && location !== undefined && isSafeRelativeRedirect(location) ? location : '/';
}

/** Redirect (unsafe locations fall back to `/`). */
export function redirect(location: string): Response {
  return withSecurity(new Response(null, { status: 302, headers: { Location: safeRedirectTarget(location) } }), HTML_CSP);
}
