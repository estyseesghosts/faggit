/** Client behaviour: copy, line selection, fragments, finder, shortcuts, highlighting. */
import { splitHighlightedLines } from '../render/highlight';

type Hljs = {
  highlight: (code: string, opts: { language: string; ignoreIllegals?: boolean }) => { value: string };
  highlightAuto: (code: string, langSubset?: string[]) => { value: string; language?: string };
  getLanguage: (name: string) => unknown;
};
type HljsWindow = Window & { hljs?: Hljs };

function hljs(): Hljs | null {
  const w = window as HljsWindow;
  return w.hljs ?? null;
}

/** Copies text with clipboard API + fallback; shows toast. */
async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch { /* ignore */ }
    ta.remove();
  }
  const toast = document.getElementById('copy-toast');
  if (toast) {
    toast.hidden = false;
    toast.textContent = 'Copied';
    window.setTimeout(() => { toast.hidden = true; }, 1200);
  }
}

function diskPathText(): string {
  const el = document.querySelector('.pathtext');
  return el ? (el.getAttribute('title') ?? el.textContent ?? '') : '';
}

/** Sets up copy buttons. */
function initCopy(): void {
  document.addEventListener('click', (ev) => {
    const t = ev.target as HTMLElement;
    const btn = t.closest('[data-copy]') as HTMLElement | null;
    if (btn) {
      const text = btn.getAttribute('data-copy') ?? '';
      void copyText(text);
      return;
    }
    const helpBtn = t.closest('#help-btn');
    if (helpBtn) {
      const m = document.getElementById('help-modal');
      if (m) m.hidden = false;
      return;
    }
    if (t.closest('[data-close-help]')) {
      const m = document.getElementById('help-modal');
      if (m) m.hidden = true;
      return;
    }
    const themeBtn = t.closest('[data-theme-toggle]');
    if (themeBtn) {
      const cur = document.documentElement.getAttribute('data-theme');
      const next = cur === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      try { localStorage.setItem('gitshelf-theme', next); } catch { /* ignore */ }
      return;
    }
    const finderOpen = t.closest('[data-finder-open]');
    if (finderOpen) {
      openFinder(finderOpen.getAttribute('data-repo') ?? '', finderOpen.getAttribute('data-ref') ?? '');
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
  document.querySelectorAll('.coderow, .blamerow').forEach((row) => {
    const el = row as HTMLElement;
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
    const link = (ev.target as HTMLElement).closest('[data-line-link]') as HTMLElement | null;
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
  const editorTpl = document.querySelector('meta[name="editor-url"]')?.getAttribute('content') ?? '';
  void editorTpl;
  menu.innerHTML = items.filter((i) => i.values.length).map((i) => `<div><span>${i.label}: </span><code>${i.values[0]}</code> <button type="button" data-copy-line="${i.values[0].replace(/"/g, '&quot;')}">Copy</button></div>`).join('');
  document.body.appendChild(menu);
  menu.addEventListener('click', (ev) => {
    const b = (ev.target as HTMLElement).closest('[data-copy-line]');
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
        const tpl = document.createElement('template');
        tpl.innerHTML = htmlText;
        el.replaceChildren(...Array.from(tpl.content.childNodes));
        el.removeAttribute('data-frag');
      })
      .catch(() => {
        el.innerHTML = `<span class="muted">Failed to load. </span><a href="${url}">Retry</a>`;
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

/** Highlight code view via window.hljs. */
function highlightCode(): void {
  const h = hljs();
  if (!h) return;
  const run = (): void => {
    const blocks = document.querySelectorAll('.codeview, .blameview') as NodeListOf<HTMLElement>;
    blocks.forEach((block) => {
      const srcEl = block.querySelector('#code-src') as HTMLScriptElement | null;
      if (!srcEl) return;
      let data: { text: string; lang: string };
      try { data = JSON.parse(srcEl.textContent ?? '{}') as { text: string; lang: string }; } catch { return; }
      const text = data.text ?? '';
      if (text.length > 1024 * 1024 || text.split('\n').length > 20000) {
        const note = document.createElement('div');
        note.className = 'muted small';
        note.textContent = 'Highlighting disabled for large file';
        block.prepend(note);
        return;
      }
      const lang = data.lang || block.getAttribute('data-lang') || 'plaintext';
      if (lang === 'plaintext' || lang === 'text') return;
      let highlighted: string;
      try {
        if (h.getLanguage(lang)) highlighted = h.highlight(text, { language: lang, ignoreIllegals: true }).value;
        else highlighted = h.highlightAuto(text, ['typescript', 'javascript', 'python', 'go', 'rust', 'java', 'c', 'cpp', 'csharp', 'ruby', 'php', 'bash', 'json', 'yaml', 'xml', 'css', 'sql']).value;
      } catch { return; }
      const lines = splitHighlightedLines(highlighted);
      const cells = block.querySelectorAll('[data-line]') as NodeListOf<HTMLElement>;
      cells.forEach((cell, i) => {
        if (lines[i] !== undefined) cell.innerHTML = lines[i];
      });
    });
    // Diffs: highlight old-side and new-side sequences per file.
    document.querySelectorAll('.difffile').forEach((fileEl) => {
      const srcEl = fileEl.querySelector('.diff-src');
      if (!srcEl) return;
      let data: { old: string[]; new: string[] };
      try { data = JSON.parse(srcEl.textContent ?? '{}') as { old: string[]; new: string[] }; } catch { return; }
      const rows = fileEl.querySelectorAll('tr') as NodeListOf<HTMLTableRowElement>;
      type Cell = { el: HTMLElement; side: 'old' | 'new' | 'both' };
      const cells: Cell[] = [];
      rows.forEach((row) => {
        const tds = row.querySelectorAll('td.difftext') as NodeListOf<HTMLElement>;
        if (tds.length === 0) return;
        const cls = row.className;
        const cell = tds[0];
        if (cls.includes('addline')) cells.push({ el: cell, side: 'new' });
        else if (cls.includes('delline')) cells.push({ el: cell, side: 'old' });
        else cells.push({ el: cell, side: 'both' });
      });
      const highlightSide = (seq: string[], side: 'old' | 'new'): string[] | null => {
        if (seq.length === 0) return null;
        const joined = seq.join('\n');
        try {
          const out = h.highlight(joined, { language: 'plaintext', ignoreIllegals: true }).value;
          void out;
          // plaintext highlight is identity; use auto with common langs for real highlighting.
          const auto = h.highlightAuto(joined, ['typescript', 'javascript', 'python', 'go', 'rust', 'java', 'c', 'cpp', 'json', 'yaml']);
          return splitHighlightedLines(auto.value);
        } catch { return null; }
      };
      const oldLines = highlightSide(data.old ?? [], 'old');
      const newLines = highlightSide(data.new ?? [], 'new');
      let oi = 0; let ni = 0;
      for (const c of cells) {
        if (c.side === 'old') {
          if (oldLines && oldLines[oi] !== undefined) c.el.innerHTML = oldLines[oi];
          oi++;
        } else if (c.side === 'new') {
          if (newLines && newLines[ni] !== undefined) c.el.innerHTML = newLines[ni];
          ni++;
        } else {
          if (newLines && newLines[ni] !== undefined) c.el.innerHTML = newLines[ni];
          ni++; oi++;
        }
      }
    });
  };
  const ric = (window as unknown as { requestIdleCallback?: (cb: () => void) => void }).requestIdleCallback;
  if (ric) ric(run); else run();
}

/** File finder modal. */
let finderCache: string[] = [];
let finderRepo = ''; let finderRef = '';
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

function openFinder(repo: string, ref: string): void {
  finderRepo = repo; finderRef = ref;
  const modal = document.getElementById('finder-modal');
  const input = document.getElementById('finder-input') as HTMLInputElement | null;
  if (!modal || !input) return;
  modal.hidden = false;
  input.value = '';
  input.focus();
  const load = (): void => {
    if (finderCache.length && finderRepo === repo && finderRef === ref) { renderFinder(''); return; }
    void fetch(`/_/frag/files?repo=${encodeURIComponent(repo)}&ref=${encodeURIComponent(ref)}`)
      .then((r) => r.json() as Promise<{ files: string[] }>)
      .then((data) => { finderCache = data.files ?? []; renderFinder(''); })
      .catch(() => { finderCache = []; });
  };
  load();
  input.oninput = () => renderFinder(input.value);
  input.onkeydown = (ev) => {
    if (ev.key === 'Escape') modal.hidden = true;
    if (ev.key === 'Enter') {
      const first = document.querySelector('#finder-results a') as HTMLAnchorElement | null;
      if (first) location.href = first.href;
    }
  };
}

function renderFinder(q: string): void {
  const ul = document.getElementById('finder-results');
  if (!ul) return;
  const scored = finderCache.map((f) => ({ f, s: fuzzyScore(q, f) })).filter((x) => x.s >= 0).sort((a, b) => b.s - a.s).slice(0, 50);
  ul.innerHTML = scored.map((x) => {
    const enc = x.f.split('/').map(encodeURIComponent).join('/');
    const refEnc = finderRef === ':worktree' ? '%3Aworktree' : finderRef.split('/').map(encodeURIComponent).join('/');
    return `<li><a href="/${finderRepo}/-/blob/${refEnc}/${enc}">${x.f}</a></li>`;
  }).join('') || '<li class="muted">No matches</li>';
}

/** Keyboard shortcuts. */
function initKeyboard(): void {
  let gPending = false;
  document.addEventListener('keydown', (ev) => {
    const target = ev.target as HTMLElement;
    if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable) return;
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
      const btn = document.querySelector('[data-finder-open]') as HTMLElement | null;
      const repo = btn?.getAttribute('data-repo') ?? '';
      const ref = btn?.getAttribute('data-ref') ?? 'HEAD';
      // data-repo holds escaped id; decode segments
      openFinder(decodeURIComponent(repo), decodeURIComponent(ref));
      return;
    }
    if (key === 'y') {
      const m = /\/-\/(?:tree|blob|blame)\/([^/]+(?:\/[^/]+)*?)(?:\/|$)/.exec(location.pathname);
      void m;
      const sha = document.querySelector('code')?.textContent ?? '';
      void sha;
      // Permalink: replace ref segment with sha if present in page (40hex in URL or code).
      const urlSha = (/[0-9a-f]{40}/.exec(location.pathname + location.href) ?? [])[0];
      if (urlSha) {
        const pinned = location.pathname.replace(/[0-9a-f]{40}/, urlSha);
        history.replaceState(null, '', pinned + location.hash);
      }
      return;
    }
    if (key === 'p') { ev.preventDefault(); void copyText(diskPathText()); return; }
    if (key === 'b') {
      const blobLink = document.querySelector('a[href*="/-/blame/"]') as HTMLAnchorElement | null;
      if (blobLink) location.href = blobLink.href;
      return;
    }
    if (key === '/') {
      ev.preventDefault();
      const s = document.querySelector('.globalsearch input, input[name="q"]') as HTMLInputElement | null;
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
      if (key === 'c') { const a = document.querySelector('.tab.active') as HTMLAnchorElement | null; if (a) location.href = a.href; }
      if (key === 'h') { const a = document.querySelector('a[href*="/-/commits/"]') as HTMLAnchorElement | null; if (a) location.href = a.href; }
      if (key === 'b') { const a = document.querySelector('a[href*="/-/branches"]') as HTMLAnchorElement | null; if (a) location.href = a.href; }
    }
  });
}

/** Relative times refresh. */
function refreshTimes(): void {
  document.querySelectorAll('time[datetime]').forEach((el) => {
    const t = el as HTMLElement;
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

/** Ref selector filter + tree filter + diff filter + viewed. */
function initFilters(): void {
  document.addEventListener('input', (ev) => {
    const t = ev.target as HTMLInputElement;
    if (t.hasAttribute('data-ref-filter')) {
      const menu = t.closest('.refmenu');
      const q = t.value.toLowerCase();
      menu?.querySelectorAll('.refitem').forEach((el) => {
        const a = el as HTMLElement;
        a.style.display = a.textContent?.toLowerCase().includes(q) ? '' : 'none';
      });
    }
    if (t.hasAttribute('data-tree-filter')) {
      const q = t.value.toLowerCase();
      document.querySelectorAll('.treeitem').forEach((el) => {
        (el as HTMLElement).style.display = el.textContent?.toLowerCase().includes(q) ? '' : 'none';
      });
    }
    if (t.hasAttribute('data-diff-filter')) {
      const q = t.value.toLowerCase();
      document.querySelectorAll('.filelist li').forEach((el) => {
        (el as HTMLElement).style.display = el.textContent?.toLowerCase().includes(q) ? '' : 'none';
      });
    }
  });
  document.addEventListener('change', (ev) => {
    const t = ev.target as HTMLInputElement;
    if (t.hasAttribute('data-viewed')) {
      const key = t.getAttribute('data-viewed') ?? '';
      try {
        const stored = JSON.parse(localStorage.getItem('gitshelf-viewed') ?? '{}') as Record<string, boolean>;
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
    const stored = JSON.parse(localStorage.getItem('gitshelf-viewed') ?? '{}') as Record<string, boolean>;
    document.querySelectorAll('[data-viewed]').forEach((el) => {
      const input = el as HTMLInputElement;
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
    const btn = (ev.target as HTMLElement).closest('[data-pane-toggle]') as HTMLElement | null;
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
  const boxes = document.querySelectorAll('[data-viewed]') as NodeListOf<HTMLInputElement>;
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
