/** Host/method checks, headers, CSP. */

/** CSP for HTML pages. */
export const HTML_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

/** CSP for raw endpoint. */
export const RAW_CSP = "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'";

/** Result of security check. */
export type SecurityCheck = { ok: true } | { ok: false; response: Response };

/** Extracts hostname from Host header. */
function hostName(req: Request): string {
  const h = req.headers.get('host') ?? '';
  return h.split(':')[0].toLowerCase();
}

/** Checks Host allowlist, method, Sec-Fetch-Site. */
export function checkRequest(req: Request): SecurityCheck {
  const method = req.method;
  if (method !== 'GET' && method !== 'HEAD') {
    return { ok: false, response: new Response('Method Not Allowed', { status: 405, headers: securityHeaders() }) };
  }
  const hn = hostName(req);
  if (hn !== '127.0.0.1' && hn !== 'localhost') {
    return { ok: false, response: new Response('Misdirected Request: Host not allowed', { status: 421, headers: securityHeaders() }) };
  }
  const fetchSite = req.headers.get('sec-fetch-site');
  if (fetchSite && fetchSite.toLowerCase() === 'cross-site') {
    return { ok: false, response: new Response('Forbidden', { status: 403, headers: securityHeaders() }) };
  }
  return { ok: true };
}

/** Base security headers. */
export function securityHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Resource-Policy': 'same-origin',
    ...extra,
  };
}

/** Adds security headers (+CSP) to a response. */
export function withSecurity(resp: Response, csp: string = HTML_CSP): Response {
  const headers = new Headers(resp.headers);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'no-referrer');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Cross-Origin-Resource-Policy', 'same-origin');
  headers.set('Content-Security-Policy', csp);
  return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers });
}
