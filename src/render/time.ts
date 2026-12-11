/** Time and size formatting. */
import { html, type Html } from './html';

/** Relative time like "3 days ago"; `—` for a missing (0) timestamp. */
export function relTime(tsSec: number): string {
  if (!tsSec) return '—';
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - tsSec);
  if (diff < 60) return 'just now';
  if (diff < 3600) {
    const m = Math.floor(diff / 60);
    return `${m} minute${m === 1 ? '' : 's'} ago`;
  }
  if (diff < 86400) {
    const h = Math.floor(diff / 3600);
    return `${h} hour${h === 1 ? '' : 's'} ago`;
  }
  if (diff < 86400 * 30) {
    const d = Math.floor(diff / 86400);
    return `${d} day${d === 1 ? '' : 's'} ago`;
  }
  if (diff < 86400 * 365) {
    const mo = Math.floor(diff / (86400 * 30));
    return `${mo} month${mo === 1 ? '' : 's'} ago`;
  }
  const y = Math.floor(diff / (86400 * 365));
  return `${y} year${y === 1 ? '' : 's'} ago`;
}

/** Absolute date string; `—` for a missing (0) timestamp. */
export function fmtDate(tsSec: number): string {
  if (!tsSec) return '—';
  return new Date(tsSec * 1000).toLocaleDateString(
    undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

/**
 * `<time>` element with relative text and the absolute date as title.
 * A missing (0) timestamp renders as `—` with no element, matching
 * `relTime`/`fmtDate` instead of showing a bogus 1970 datetime.
 */
export function timeEl(tsSec: number): Html {
  if (!tsSec) return html`—`;
  const iso = new Date(tsSec * 1000).toISOString();
  return html`<time datetime="${iso}" title="${fmtDate(tsSec)}">${relTime(tsSec)}</time>`;
}

/** Human-readable byte size, `—` for negative/unknown sizes. */
export function fmtBytes(n: number): string {
  if (n < 0) return '—';
  if (n < 1024) return `${n} B`;
  const units = ['kB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(1)} ${units[i]}`;
}

/** First 7 characters of a commit hash, or empty for a missing hash. */
export function shortSha(sha: string): string { return sha ? sha.slice(0, 7) : ''; }
