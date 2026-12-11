/** Host/method checks, headers, CSP. */

/** CSP for HTML pages. */
export const HTML_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

/** CSP for raw endpoint. */
export const RAW_CSP = "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'";

/** Result of security check. */
export type SecurityCheck = { ok: true } | { ok: false; response: Response };

/** Splits the Host header into hostname and port ('' when absent). */
function hostParts(req: Request): { name: string; port: string } {
  const h = (req.headers.get('host') ?? '').trim().toLowerCase();
  const idx = h.lastIndexOf(':');
  if (idx < 0) return { name: h, port: '' };
  return { name: h.slice(0, idx), port: h.slice(idx + 1) };
}

/** The one state-changing endpoint: rescan may be POSTed, never GET/HEAD. */
const POST_PATH = '/_/rescan';

/**
 * Checks Host allowlist, method, Sec-Fetch-Site.
 *
 * SPEC §6 requires the Host allowlist `127.0.0.1:<port>` / `localhost:<port>`.
 * The hostname check alone stops DNS-rebinding (an attacker site cannot set
 * a loopback Host), but a mismatched port means the request was addressed to
 * some other local service's port while claiming this origin, so when the
 * configured port is known (non-zero) the Host port must equal it exactly.
 * Port 0 means the OS chose an ephemeral port at serve time, which
 * `checkRequest` cannot know; the hostname check still applies then.
 * Everything is read-only GET/HEAD except POST /_/rescan (which refreshes
 * in-memory discovery state — a side effect that must not ride on GET).
 */
export function checkRequest(req: Request, expectedPort?: number): SecurityCheck {
  const method = req.method;
  let pathname = '';
  try { pathname = new URL(req.url).pathname; } catch { pathname = ''; }
  const methodOk = method === 'GET' || method === 'HEAD' || (method === 'POST' && pathname === POST_PATH);
  if (!methodOk) {
    return { ok: false, response: new Response('Method Not Allowed', { status: 405, headers: securityHeaders() }) };
  }
  const { name: hn, port: hostPort } = hostParts(req);
  const portOk = expectedPort === undefined || expectedPort <= 0 || hostPort === String(expectedPort);
  if ((hn !== '127.0.0.1' && hn !== 'localhost') || !portOk) {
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
