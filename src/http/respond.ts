/** Response helpers: html/json/raw/stream, ETag, errors. */
import { withSecurity, HTML_CSP, RAW_CSP } from './security';
import { escapeHtml } from '../render/html';

/** HTML response. */
export function htmlResponse(body: string, status = 200, extraHeaders: Record<string, string> = {}): Response {
  const headers: Record<string, string> = { 'Content-Type': 'text/html; charset=utf-8', ...extraHeaders };
  return withSecurity(new Response(body, { status, headers }), HTML_CSP);
}

/** JSON response with ETag support. */
export function jsonResponse(data: unknown, req?: Request, etag?: string): Response {
  const body = JSON.stringify(data);
  const headers: Record<string, string> = { 'Content-Type': 'application/json; charset=utf-8' };
  if (etag) {
    headers['ETag'] = etag;
    if (req && req.headers.get('if-none-match') === etag) {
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

export function rawResponse(body: RawBody, contentType: string, opts: { etag?: string; cacheControl?: string; download?: boolean; filename?: string; req?: Request } = {}): Response {
  const headers: Record<string, string> = { 'Content-Type': contentType, 'Cache-Control': opts.cacheControl ?? 'no-cache' };
  if (opts.etag) headers['ETag'] = opts.etag;
  if (opts.download && opts.filename) headers['Content-Disposition'] = `attachment; filename="${opts.filename.replace(/"/g, '')}"`;
  else if (opts.download) headers['Content-Disposition'] = 'attachment';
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

/** Redirect. */
export function redirect(location: string): Response {
  return withSecurity(new Response(null, { status: 302, headers: { Location: location } }), HTML_CSP);
}
