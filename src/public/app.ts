/** Client behaviour: copy, line selection, fragments, finder, shortcuts, highlighting. */
import { splitHighlightedLines } from '../render/highlight';

type Hljs = {
  highlight: (code: string, opts: { language: string; ignoreIllegals?: boolean }) => { value: string };
  highlightAuto: (code: string, langSubset?: string[]) => { value: string; language?: string };
  getLanguage: (name: string) => unknown;
};
type HljsWindow = Window & { hljs?: Hljs };

/** Languages tried by highlightAuto when no specific language is known. */
const AUTO_LANGS = ['typescript', 'javascript', 'python', 'go', 'rust', 'java', 'c', 'cpp', 'csharp', 'ruby', 'php', 'bash', 'json', 'yaml', 'xml', 'css', 'sql'];

function hljs(): Hljs | null {
  const w = window as HljsWindow;
  return w.hljs ?? null;
}

/** Shows the copy toast with the given message. */
function showToast(message: string): void {
  const toast = document.getElementById('copy-toast');
  if (!toast) return;
  toast.hidden = false;
  toast.textContent = message;
  window.setTimeout(() => { toast.hidden = true; }, 1200);
}

/** Copies text with clipboard API + fallback; toasts only on real success. */
async function copyText(text: string): Promise<void> {
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
  }
  showToast(ok ? 'Copied' : 'Copy failed');
}

/** Closest HTMLElement matching selector from an event target, if any. */
function closestFrom(ev: Event, selector: string): HTMLElement | null {
  const target = ev.target instanceof Element ? ev.target : null;
  const el = target?.closest(selector);
  return el instanceof HTMLElement ? el : null;
}

/** Decodes each `/`-separated segment of an escaped id/ref (malformed escapes kept raw). */
function decodePathSegments(value: string): string {
  return value.split('/').map((s) => {
    try { return decodeURIComponent(s); } catch { return s; }
  }).join('/');
}

/** Encodes each `/`-separated segment for a URL path (`-` stays the view separator on the server). */
function encodePathSegments(value: string): string {
  return value.split('/').map((s) => (s === '-' ? '%2D' : encodeURIComponent(s))).join('/');
}

/** Encodes a ref for a URL path, keeping the `:worktree` pseudo-ref intact. */
function encodeRefForUrl(ref: string): string {
  return ref === ':worktree' ? '%3Aworktree' : encodePathSegments(ref);
}

function diskPathText(): string {
  const el = document.querySelector('.pathtext');
  return el ? (el.getAttribute('title') ?? el.textContent ?? '') : '';
}

/** Sets up copy buttons. */
function initCopy(): void {
  document.addEventListener('click', (ev) => {
    const btn = closestFrom(ev, '[data-copy]');
    if (btn) {
      const text = btn.getAttribute('data-copy') ?? '';
      void copyText(text);
      return;
    }
    if (closestFrom(ev, '#help-btn')) {
      const m = document.getElementById('help-modal');
      if (m) m.hidden = false;
      return;
    }
    if (closestFrom(ev, '[data-close-help]')) {
      const m = document.getElementById('help-modal');
      if (m) m.hidden = true;
      return;
    }
    if (closestFrom(ev, '[data-theme-toggle]')) {
      const cur = document.documentElement.getAttribute('data-theme');
      const next = cur === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      try { localStorage.setItem('gitshelf-theme', next); } catch { /* ignore */ }
      return;
    }
    const finderOpen = closestFrom(ev, '[data-finder-open]');
    if (finderOpen) {
      // Attributes hold URL-escaped ids/refs; store decoded values and
      // re-encode per segment wherever they are put into a URL or fetch.
      openFinder(
        decodePathSegments(finderOpen.getAttribute('data-repo') ?? ''),
        decodePathSegments(finderOpen.getAttribute('data-ref') ?? ''),
      );
      return;
    }
  });
}

/** Line selection from hash #L10-L20. */
function selectedRange(): { from: number; to: number } | null {
  const m = /#L(\d+)(?:-L(\d+))?/.exec(location.hash);
  if (!m) return null;
  const from = Number(m[1]);
  const to = m[2] ? Number(m[2]) : from;
  return { from: Math.min(from, to), to: Math.max(from, to) };
}

function applySelection(): void {
  const range = selectedRange();
  document.querySelectorAll<HTMLElement>('.coderow, .blamerow').forEach((el) => {
    const n = Number(el.getAttribute('id')?.replace('L', '') ?? '0');
    if (range && n >= range.from && n <= range.to) el.classList.add('selected');
    else el.classList.remove('selected');
  });
  if (range) {
    const first = document.getElementById(`L${range.from}`);
    if (first) first.scrollIntoView({ block: 'nearest' });
  }
}

function initLineSelection(): void {
  let anchor: number | null = null;
  document.addEventListener('click', (ev) => {
    const link = closestFrom(ev, '[data-line-link]');
    if (!link) return;
    const n = Number(link.getAttribute('data-line-link'));
    if (ev.shiftKey && anchor !== null) {
      ev.preventDefault();
      const from = Math.min(anchor, n); const to = Math.max(anchor, n);
      history.replaceState(null, '', `#L${from}-L${to}`);
      applySelection();
      showCopyMenu(from, to);
      return;
    }
    anchor = n;
    history.replaceState(null, '', `#L${n}`);
    applySelection();
  });
  window.addEventListener('hashchange', applySelection);
  applySelection();
}

function showCopyMenu(from: number, to: number): void {
  const existing = document.getElementById('line-copy-menu');
  if (existing) existing.remove();
  const menu = document.createElement('div');
  menu.id = 'line-copy-menu';
  menu.className = 'box line-menu';
  const disk = diskPathText();
  const withLine = disk ? `${disk}:${from}${to !== from ? `-${to}` : ''}` : '';
  const items: Array<{ label: string; values: string[] }> = [
    { label: 'Disk path with line', values: withLine ? [withLine] : [] },
    { label: 'Permalink', values: [location.href] },
  ];
  // Build with DOM APIs: values are raw disk paths / URLs and must never
  // be interpolated into innerHTML or a quoted attribute.
  for (const item of items) {
    const value = item.values[0] ?? '';
    if (!value) continue;
    const row = document.createElement('div');
    const label = document.createElement('span');
    label.textContent = `${item.label}: `;
    const code = document.createElement('code');
    code.textContent = value;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = 'Copy';
    btn.setAttribute('data-copy-line', value);
    row.append(label, code, document.createTextNode(' '), btn);
    menu.append(row);
  }
  document.body.appendChild(menu);
  menu.addEventListener('click', (ev) => {
    const b = closestFrom(ev, '[data-copy-line]');
    if (b) void copyText(b.getAttribute('data-copy-line') ?? '');
  });
  window.setTimeout(() => { menu.remove(); }, 8000);
}

/** Lazy fragments. */
function initFragments(): void {
  const load = (el: Element): void => {
    const url = el.getAttribute('data-frag');
    if (!url) return;
    void fetch(url, { headers: { Accept: 'text/html' } })
      .then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.text(); })
      .then((htmlText) => {
        if (el.getAttribute('data-frag-patch') === 'lastcommits') {
          // Bare `<tr data-entry>` rows: parse them inside a table host so
          // table-row markup is preserved, then move each row's cells into
          // the matching main-table row and drop the container.
          const host = document.createElement('table');
          host.innerHTML = htmlText;
          host.querySelectorAll<HTMLTableRowElement>('tr[data-entry]').forEach((fragRow) => {
            const name = fragRow.getAttribute('data-entry');
            if (name === null) return;
            // Compare attribute values directly: entry names are untrusted
            // text and must not be interpolated into a CSS selector.
            const targetRow = Array.from(document.querySelectorAll<HTMLTableRowElement>('tr[data-entry]'))
              .find((r) => r.getAttribute('data-entry') === name);
            if (!targetRow) return;
            for (const cellSelector of ['[data-lc]', '[data-date]']) {
              const srcCell = fragRow.querySelector(cellSelector);
              const dstCell = targetRow.querySelector(cellSelector);
              if (srcCell && dstCell) dstCell.replaceChildren(...Array.from(srcCell.childNodes));
            }
          });
          el.remove();
          return;
        }
        const tpl = document.createElement('template');
        // Same-origin server fragment (escaped server-side); template
        // content is inert until moved into the document.
        tpl.innerHTML = htmlText;
        el.replaceChildren(...Array.from(tpl.content.childNodes));
        el.removeAttribute('data-frag');
      })
      .catch(() => {
        const span = document.createElement('span');
        span.className = 'muted';
        span.textContent = 'Failed to load. ';
        const retry = document.createElement('a');
        retry.textContent = 'Retry';
        if (url.startsWith('/')) retry.href = url;
        el.replaceChildren(span, retry);
      });
  };
  const frags = document.querySelectorAll('[data-frag]');
  if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) if (e.isIntersecting) { load(e.target); io.unobserve(e.target); }
    }, { rootMargin: '200px' });
    frags.forEach((f) => io.observe(f));
  } else {
    frags.forEach((f) => load(f));
  }
}

/** Parses a JSON script block into a plain object, or null when malformed. */
function parseJsonObject(text: string | null): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text ?? '{}');
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) out[key] = entry;
    return out;
  } catch { return null; }
}

function stringField(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  return typeof value === 'string' ? value : '';
}

function stringArrayField(obj: Record<string, unknown>, key: string): string[] {
  const value = obj[key];
  return Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : [];
}

/** Highlights plain code/blame blocks from their embedded JSON source. */
function highlightCodeBlocks(h: Hljs): void {
  document.querySelectorAll<HTMLElement>('.codeview, .blameview').forEach((block) => {
    const srcEl = block.querySelector('#code-src');
    if (!srcEl) return;
    const data = parseJsonObject(srcEl.textContent);
    if (!data) return;
    const text = stringField(data, 'text');
    if (text.length > 1024 * 1024 || text.split('\n').length > 20000) {
      const note = document.createElement('div');
      note.className = 'muted small';
      note.textContent = 'Highlighting disabled for large file';
      block.prepend(note);
      return;
    }
    const lang = stringField(data, 'lang') || block.getAttribute('data-lang') || 'plaintext';
    if (lang === 'plaintext' || lang === 'text') return;
    let highlighted: string;
    try {
      if (h.getLanguage(lang)) highlighted = h.highlight(text, { language: lang, ignoreIllegals: true }).value;
      else highlighted = h.highlightAuto(text, AUTO_LANGS).value;
    } catch { return; }
    const lines = splitHighlightedLines(highlighted);
    block.querySelectorAll<HTMLElement>('[data-line]').forEach((cell, i) => {
      if (lines[i] !== undefined) cell.innerHTML = lines[i];
    });
  });
}

type DiffCell = { el: HTMLElement; side: 'old' | 'new' | 'both' | 'skip' };

/**
 * Collects diff text cells with their side from row/cell classes.
 * Unified rows hold one `td.difftext` (side from the row class; context
 * rows are 'both'). Split rows hold two: context rows carry the same
 * line on both sides ('old' left, 'new' right); add/del pair rows mark
 * real cells with addline/delline and leave the missing side as an
 * empty unclassed placeholder, which is 'skip' (consumes no sequence).
 */
function diffCells(fileEl: Element): DiffCell[] {
  const cells: DiffCell[] = [];
  fileEl.querySelectorAll<HTMLTableRowElement>('tr').forEach((row) => {
    const rowCells = row.querySelectorAll<HTMLElement>('td.difftext');
    if (rowCells.length === 1) {
      const cell = rowCells[0];
      if (row.className.includes('addline')) cells.push({ el: cell, side: 'new' });
      else if (row.className.includes('delline')) cells.push({ el: cell, side: 'old' });
      else cells.push({ el: cell, side: 'both' });
      return;
    }
    if (rowCells.length === 2) {
      const [left, right] = rowCells;
      if (row.className.includes('ctxline')) {
        cells.push({ el: left, side: 'old' }, { el: right, side: 'new' });
      } else {
        cells.push({ el: left, side: left.className.includes('delline') ? 'old' : 'skip' });
        cells.push({ el: right, side: right.className.includes('addline') ? 'new' : 'skip' });
      }
    }
  });
  return cells;
}

/**
 * Highlights one diff side sequence, or null. Uses the payload's `lang`
 * when hljs knows it; otherwise (empty/plaintext/unknown) auto-detects.
 * Oversized sequences are skipped, matching the code-view guard.
 */
function highlightDiffSide(h: Hljs, seq: string[], lang: string): string[] | null {
  if (seq.length === 0 || seq.length > 20000) return null;
  const joined = seq.join('\n');
  if (joined.length > 1024 * 1024) return null;
  try {
    const known = lang !== '' && lang !== 'plaintext' && lang !== 'text' && Boolean(h.getLanguage(lang));
    const value = known
      ? h.highlight(joined, { language: lang, ignoreIllegals: true }).value
      : h.highlightAuto(joined, AUTO_LANGS).value;
    return splitHighlightedLines(value);
  } catch { return null; }
}

/** Highlights diffs: old-side and new-side sequences per file. */
function highlightDiffs(h: Hljs): void {
  document.querySelectorAll('.difffile').forEach((fileEl) => {
    const srcEl = fileEl.querySelector('.diff-src');
    if (!srcEl) return;
    const data = parseJsonObject(srcEl.textContent);
    if (!data) return;
    const lang = stringField(data, 'lang');
    const oldLines = highlightDiffSide(h, stringArrayField(data, 'old'), lang);
    const newLines = highlightDiffSide(h, stringArrayField(data, 'new'), lang);
    let oi = 0;
    let ni = 0;
    for (const c of diffCells(fileEl)) {
      if (c.side === 'old') {
        if (oldLines && oldLines[oi] !== undefined) c.el.innerHTML = oldLines[oi];
        oi++;
      } else if (c.side === 'new') {
        if (newLines && newLines[ni] !== undefined) c.el.innerHTML = newLines[ni];
        ni++;
      } else if (c.side === 'both') {
        if (newLines && newLines[ni] !== undefined) c.el.innerHTML = newLines[ni];
        ni++;
        oi++;
      }
      // 'skip': empty split placeholder; consumes no sequence index.
    }
  });
}

/** Highlight code view via window.hljs. */
function highlightCode(): void {
  const h = hljs();
  if (!h) return;
  const run = (): void => {
    highlightCodeBlocks(h);
    highlightDiffs(h);
  };
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(run);
  else run();
}

/** File finder modal. */
let finderCache: string[] = [];
let finderRepo = ''; let finderRef = '';
let finderGeneration = 0;
let finderAbort: AbortController | null = null;

function fuzzyScore(query: string, candidate: string): number {
  if (!query) return 0;
  const q = query.toLowerCase(); const c = candidate.toLowerCase();
  let qi = 0; let score = 0; let contiguous = 0;
  for (let i = 0; i < c.length && qi < q.length; i++) {
    if (c[i] === q[qi]) {
      qi++;
      contiguous++;
      score += contiguous * 2;
      if (i === 0 || c[i - 1] === '/' || c[i - 1] === '.' || c[i - 1] === '-') score += 5;
    } else contiguous = 0;
  }
  if (qi < q.length) return -1;
  const base = candidate.split('/').pop() ?? candidate;
  if (base.toLowerCase().includes(q)) score += 20;
  return score;
}

/** Extracts a validated string list from an untrusted JSON payload. */
function filesFromPayload(data: unknown): string[] {
  if (typeof data !== 'object' || data === null) return [];
  for (const [key, value] of Object.entries(data)) {
    if (key === 'files') {
      return Array.isArray(value) ? value.filter((f): f is string => typeof f === 'string') : [];
    }
  }
  return [];
}

function openFinder(repo: string, ref: string): void {
  // A cached list belongs to its repo/ref; never render it under another.
  if (finderRepo !== repo || finderRef !== ref) finderCache = [];
  finderRepo = repo; finderRef = ref;
  // Invalidate any in-flight load for a previous repo/ref: its response
  // must not render (or overwrite the cache) after this open.
  const generation = ++finderGeneration;
  finderAbort?.abort();
  const controller = new AbortController();
  finderAbort = controller;
  const modal = document.getElementById('finder-modal');
  const inputEl = document.getElementById('finder-input');
  const input = inputEl instanceof HTMLInputElement ? inputEl : null;
  if (!modal || !input) return;
  modal.hidden = false;
  input.value = '';
  input.focus();
  const load = (): void => {
    if (finderCache.length && finderRepo === repo && finderRef === ref) { renderFinder(''); return; }
    void fetch(`/_/frag/files?repo=${encodeURIComponent(repo)}&ref=${encodeURIComponent(ref)}`, { signal: controller.signal })
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json() as Promise<unknown>;
      })
      .then((data) => {
        if (generation !== finderGeneration || finderRepo !== repo || finderRef !== ref) return;
        finderCache = filesFromPayload(data);
        renderFinder('');
      })
      .catch((e: unknown) => {
        if (generation !== finderGeneration) return;
        if (e instanceof DOMException && e.name === 'AbortError') return;
        finderCache = [];
      });
  };
  load();
  input.oninput = () => renderFinder(input.value);
  input.onkeydown = (ev) => {
    if (ev.key === 'Escape') modal.hidden = true;
    if (ev.key === 'Enter') {
      const first = document.querySelector<HTMLAnchorElement>('#finder-results a');
      if (first) location.href = first.href;
    }
  };
}

function renderFinder(q: string): void {
  const ul = document.getElementById('finder-results');
  if (!ul) return;
  const scored = finderCache.map((f) => ({ f, s: fuzzyScore(q, f) })).filter((x) => x.s >= 0).sort((a, b) => b.s - a.s).slice(0, 50);
  ul.replaceChildren();
  if (scored.length === 0) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = 'No matches';
    ul.append(li);
    return;
  }
  // DOM construction: file paths are untrusted text, and the repo id/ref
  // go into the href only as per-segment percent-encoded components.
  const hrefBase = `/${encodePathSegments(finderRepo)}/-/blob/${encodeRefForUrl(finderRef)}`;
  for (const x of scored) {
    const li = document.createElement('li');
    const a = document.createElement('a');
    a.href = `${hrefBase}/${encodePathSegments(x.f)}`;
    a.textContent = x.f;
    li.append(a);
    ul.append(li);
  }
}

/** Keyboard shortcuts. */
function initKeyboard(): void {
  let gPending = false;
  document.addEventListener('keydown', (ev) => {
    const target = ev.target instanceof Element ? ev.target : null;
    if (!target) return;
    if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return;
    if (target instanceof HTMLElement && target.isContentEditable) return;
    const key = ev.key;
    if (key === 'Escape') {
      const fm = document.getElementById('finder-modal'); if (fm) fm.hidden = true;
      const hm = document.getElementById('help-modal'); if (hm) hm.hidden = true;
      return;
    }
    if (ev.shiftKey && (key === 'P')) {
      ev.preventDefault();
      const repoPath = document.querySelector('.pathitem .pathtext')?.getAttribute('title') ?? '';
      if (repoPath) void copyText(repoPath);
      return;
    }
    if (key === 't') {
      ev.preventDefault();
      const btn = document.querySelector<HTMLElement>('[data-finder-open]');
      const repo = btn?.getAttribute('data-repo') ?? '';
      const ref = btn?.getAttribute('data-ref') ?? 'HEAD';
      // data-repo holds escaped id; decode per segment to the canonical id/ref.
      openFinder(decodePathSegments(repo), decodePathSegments(ref));
      return;
    }
    if (key === 'y') {
      // Permalink to the current commit: blob/blame pages carry a
      // sha-pinned Permalink link; go there when one is present.
      const links = document.querySelectorAll<HTMLAnchorElement>('a[href*="/-/blob/"]');
      for (const link of links) {
        let hrefPath = '';
        try { hrefPath = new URL(link.href).pathname; } catch { continue; }
        if (/[0-9a-f]{40}/.test(hrefPath)) {
          if (link.href !== location.href) location.href = link.href;
          break;
        }
      }
      return;
    }
    if (key === 'p') { ev.preventDefault(); void copyText(diskPathText()); return; }
    if (key === 'b') {
      const blobLink = document.querySelector<HTMLAnchorElement>('a[href*="/-/blame/"]');
      if (blobLink) location.href = blobLink.href;
      return;
    }
    if (key === '/') {
      ev.preventDefault();
      const s = document.querySelector<HTMLInputElement>('.globalsearch input, input[name="q"]');
      if (s) s.focus();
      return;
    }
    if (key === '?') {
      const m = document.getElementById('help-modal'); if (m) m.hidden = false;
      return;
    }
    if (key === 'g') { gPending = true; window.setTimeout(() => { gPending = false; }, 800); return; }
    if (gPending) {
      gPending = false;
      if (key === 'c') { const a = document.querySelector<HTMLAnchorElement>('.tab.active'); if (a) location.href = a.href; }
      if (key === 'h') { const a = document.querySelector<HTMLAnchorElement>('a[href*="/-/commits/"]'); if (a) location.href = a.href; }
      if (key === 'b') { const a = document.querySelector<HTMLAnchorElement>('a[href*="/-/branches"]'); if (a) location.href = a.href; }
    }
  });
}

/** Relative times refresh. */
function refreshTimes(): void {
  document.querySelectorAll<HTMLElement>('time[datetime]').forEach((t) => {
    const ts = Date.parse(t.getAttribute('datetime') ?? '');
    if (Number.isNaN(ts)) return;
    const diff = Math.max(0, Math.floor(Date.now() / 1000) - Math.floor(ts / 1000));
    let label: string;
    if (diff < 60) label = 'just now';
    else if (diff < 3600) label = `${Math.floor(diff / 60)} minutes ago`;
    else if (diff < 86400) label = `${Math.floor(diff / 3600)} hours ago`;
    else if (diff < 86400 * 30) label = `${Math.floor(diff / 86400)} days ago`;
    else label = t.textContent ?? '';
    t.textContent = label;
  });
}

/** Theme from localStorage. */
function initTheme(): void {
  try {
    const saved = localStorage.getItem('gitshelf-theme');
    if (saved === 'dark' || saved === 'light') document.documentElement.setAttribute('data-theme', saved);
  } catch { /* ignore */ }
}

/** Reads the viewed-checkbox map from localStorage, validating its shape. */
function readViewed(): Record<string, boolean> {
  const parsed = parseJsonObject(localStorage.getItem('gitshelf-viewed'));
  if (!parsed) return {};
  const out: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === 'boolean') out[key] = value;
  }
  return out;
}

/** Ref selector filter + tree filter + diff filter + viewed. */
function initFilters(): void {
  document.addEventListener('input', (ev) => {
    const t = ev.target instanceof HTMLInputElement ? ev.target : null;
    if (!t) return;
    if (t.hasAttribute('data-ref-filter')) {
      const menu = t.closest('.refmenu');
      const q = t.value.toLowerCase();
      menu?.querySelectorAll<HTMLElement>('.refitem').forEach((a) => {
        a.style.display = a.textContent?.toLowerCase().includes(q) ? '' : 'none';
      });
    }
    if (t.hasAttribute('data-tree-filter')) {
      const q = t.value.toLowerCase();
      // An item's own text is its direct link's text (nested entries have
      // their own links). It stays visible when that matches or when any
      // descendant item matches, so ancestors of a match remain visible;
      // only non-matching leaves are hidden.
      const ownText = (item: HTMLElement): string =>
        (item.querySelector(':scope > a')?.textContent ?? item.textContent ?? '').toLowerCase();
      document.querySelectorAll<HTMLElement>('.treeitem').forEach((el) => {
        const descendantMatches = Array.from(el.querySelectorAll<HTMLElement>('.treeitem'))
          .some((d) => ownText(d).includes(q));
        el.style.display = ownText(el).includes(q) || descendantMatches ? '' : 'none';
      });
    }
    if (t.hasAttribute('data-diff-filter')) {
      const q = t.value.toLowerCase();
      document.querySelectorAll<HTMLElement>('.filelist li').forEach((el) => {
        el.style.display = el.textContent?.toLowerCase().includes(q) ? '' : 'none';
      });
    }
  });
  document.addEventListener('change', (ev) => {
    const t = ev.target instanceof HTMLInputElement ? ev.target : null;
    if (!t) return;
    if (t.hasAttribute('data-viewed')) {
      const key = t.getAttribute('data-viewed') ?? '';
      try {
        const stored = readViewed();
        stored[key] = t.checked;
        localStorage.setItem('gitshelf-viewed', JSON.stringify(stored));
      } catch { /* ignore */ }
      updateViewed();
    }
    if (t.hasAttribute('data-wrap-toggle')) {
      document.body.classList.toggle('wrap-code', t.checked);
    }
  });
  // Restore viewed
  try {
    const stored = readViewed();
    document.querySelectorAll<HTMLInputElement>('[data-viewed]').forEach((input) => {
      const key = input.getAttribute('data-viewed') ?? '';
      if (stored[key]) input.checked = true;
    });
  } catch { /* ignore */ }
  updateViewed();
}

/** Collapsible panes: source lists and inspectors toggle a class on their grid (data-panes).
    Buttons carry data-pane-toggle="<gridId>:<hiddenClass>"; state persists per class. */
function initPanes(): void {
  const sync = (attr: string, hidden: boolean): void => {
    document.querySelectorAll(`[data-pane-toggle="${attr}"]`).forEach((b) => {
      b.setAttribute('aria-expanded', String(!hidden));
    });
  };
  document.querySelectorAll('[data-pane-toggle]').forEach((b) => {
    const attr = b.getAttribute('data-pane-toggle') ?? '';
    const [id, cls] = attr.split(':');
    if (!id || !cls) return;
    try {
      if (localStorage.getItem(`gitshelf:pane:${cls}`) === '1') {
        document.getElementById(id)?.classList.add(cls);
        sync(attr, true);
      }
    } catch { /* ignore */ }
  });
  document.addEventListener('click', (ev) => {
    const btn = closestFrom(ev, '[data-pane-toggle]');
    if (!btn) return;
    const attr = btn.getAttribute('data-pane-toggle') ?? '';
    const [id, cls] = attr.split(':');
    const grid = id ? document.getElementById(id) : null;
    if (!grid || !cls) return;
    const hidden = grid.classList.toggle(cls);
    sync(attr, hidden);
    try { localStorage.setItem(`gitshelf:pane:${cls}`, hidden ? '1' : '0'); } catch { /* ignore */ }
  });
}

function updateViewed(): void {
  const boxes = document.querySelectorAll<HTMLInputElement>('[data-viewed]');
  const checked = [...boxes].filter((b) => b.checked).length;
  document.querySelectorAll('[data-viewed-progress]').forEach((el) => {
    el.textContent = `${checked} / ${boxes.length} viewed`;
  });
}

/** Init on DOMContentLoaded. */
document.addEventListener('DOMContentLoaded', () => {
  initTheme();
  initCopy();
  initLineSelection();
  initFragments();
  initKeyboard();
  initFilters();
  initPanes();
  highlightCode();
  refreshTimes();
  window.setInterval(refreshTimes, 60000);
});
