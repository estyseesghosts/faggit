// Manual Definition-of-Done browser checklist (not run by `bun test`).
// Requires Playwright + a running gitshelf server against fixture repos:
//   bun add -d playwright && bunx playwright install chromium
//   bun run src/main.ts --root /tmp/gitshelf-fixtures/root --port 17943 --no-disk-cache
//   GS_BASE=http://127.0.0.1:17943 bun run manual
// Screenshots default to "$TMPDIR/gitshelf-shots" (override with GS_SHOTS).
// A screenshot only passes when the file exists and is non-trivial in size.
import { chromium } from 'playwright';
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BASE = process.env.GS_BASE ?? 'http://127.0.0.1:17943';
const ROOT = process.env.GS_ROOT ?? '/tmp/gitshelf-fixtures/root';
const OUT = process.env.GS_SHOTS ?? join(tmpdir(), 'gitshelf-shots');
mkdirSync(OUT, { recursive: true });
const results = [];
function record(name, pass, detail) {
  results.push({ name, pass: Boolean(pass), detail: String(detail ?? '') });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  ${detail ?? ''}`);
}
function sha256File(p) { return createHash('sha256').update(readFileSync(p)).digest('hex').slice(0, 16); }
async function shot(page, name) {
  const p = join(OUT, name);
  try {
    await page.screenshot({ path: p, fullPage: false });
    const size = statSync(p).size;
    return { ok: size > 1024, detail: `${name} sha256:${sha256File(p)} bytes=${size}` };
  } catch (e) {
    return { ok: false, detail: `${name} FAILED: ${e.message}` };
  }
}
async function recordShot(page, label, name, extra = '') {
  const s = await shot(page, name);
  record(label, s.ok, `${s.detail}${extra}`);
  return s;
}
const HEAD = execSync('git rev-parse HEAD', { cwd: join(ROOT, 'alpha'), encoding: 'utf8' }).trim();
const INIT_SHA = execSync("git log --reverse --format=%H -- src/main.ts | head -1", { cwd: join(ROOT, 'alpha'), encoding: 'utf8' }).trim();
console.log(`HEAD=${HEAD}`);

const browser = await chromium.launch();
try {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE });
  const page = await context.newPage();
  page.on('pageerror', (e) => console.log('PAGEERROR', e.message));

  // --- Browse every tab of alpha (light, JS on) ---
  await page.goto(`${BASE}/alpha/-/tree/main/`, { waitUntil: 'domcontentloaded' });
  const tabHrefs = await page.$$eval('a.tab', (els) => els.map((e) => e.getAttribute('href')));
  record('alpha tab bar present', tabHrefs.length >= 8, `${tabHrefs.length} tabs: ${tabHrefs.join(' ')}`);
  for (const href of tabHrefs) {
    const resp = await page.goto(`${BASE}${href}`, { waitUntil: 'domcontentloaded' });
    record(`tab ${href}`, resp.status() === 200, `status ${resp.status()}`);
  }
  await page.goto(`${BASE}/alpha/-/tree/main/`, { waitUntil: 'domcontentloaded' });
  await recordShot(page, 'screenshot light tree', 'light-tree.png');

  // --- Lazy fragment loads with JS on ---
  await page.evaluate(() => document.querySelector('.frag')?.scrollIntoView());
  const fragOk = await page.waitForSelector('.filetable tbody tr[data-entry] td[data-lc] a', { timeout: 15000 }).then(() => true).catch(() => false);
  record('last-commit fragment loaded', fragOk, fragOk ? 'last-commit cells patched in the file table' : 'no patched cells within timeout');
  await recordShot(page, 'screenshot light tree after fragments', 'light-tree-frag.png');

  // --- Jujutsu (jj) pages (only when fixtures were built with jj) ---
  const hasJjFixtures = (() => {
    try {
      execSync('jj --ignore-working-copy --no-pager --color=never --version', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      statSync(join(ROOT, 'jjrepo', '.jj'));
      return true;
    } catch { return false; }
  })();
  if (hasJjFixtures) {
    for (const [label, path, png] of [
      ['jj bookmarks', '/jjrepo/-/bookmarks', 'jj-bookmarks.png'],
      ['jj operations', '/jjrepo/-/operations', 'jj-operations.png'],
      ['jj workspaces', '/jjrepo/-/workspaces', 'jj-workspaces.png'],
    ]) {
      const resp = await page.goto(`${BASE}${path}`, { waitUntil: 'domcontentloaded' });
      record(`${label} page`, resp.status() === 200, `status ${resp.status()}`);
      await recordShot(page, `screenshot ${label}`, png);
    }
  } else {
    console.log('SKIP  jj pages (jj binary or jjrepo fixture unavailable)');
  }

  // --- Syntax highlighting applied in browser ---
  await page.goto(`${BASE}/alpha/-/blob/main/src/core.ts`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.codeview span', { timeout: 15000 }).catch(() => undefined);
  const hlCount = await page.$$eval('.codeview span', (els) => els.length).catch(() => 0);
  record('hljs spans injected', hlCount > 0, `${hlCount} spans in code view`);
  await recordShot(page, 'screenshot light blob', 'light-blob.png');

  // --- File finder (t) ---
  await page.keyboard.press('t');
  await page.waitForSelector('#finder-modal:not([hidden])', { timeout: 10000 });
  await page.fill('#finder-input', 'core.ts');
  await page.waitForSelector('#finder-results li', { timeout: 10000 }).catch(() => undefined);
  await recordShot(page, 'screenshot finder', 'finder.png');
  const finderText = await page.textContent('#finder-results');
  void finderText;
  await page.keyboard.press('Enter');
  await page.waitForURL(/\/-\/blob\//, { timeout: 10000 });
  record('finder Enter opens file', page.url().includes('core'), page.url());

  // --- Theme toggle to dark + persistence across reload ---
  await page.goto(`${BASE}/alpha/-/tree/main/`, { waitUntil: 'domcontentloaded' });
  await page.click('[data-theme-toggle]');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark', null, { timeout: 10000 }).catch(() => undefined);
  const theme1 = await page.getAttribute('html', 'data-theme');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForSelector('html[data-theme="dark"]', { timeout: 10000 }).catch(() => undefined);
  const theme2 = await page.getAttribute('html', 'data-theme');
  const storedTheme = await page.evaluate(() => localStorage.getItem('gitshelf-theme'));
  record('theme toggle to dark + persists', theme1 === 'dark' && theme2 === 'dark' && storedTheme === 'dark', `after=${theme1} reload=${theme2} stored=${storedTheme}`);
  const bgDark = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  await recordShot(page, 'screenshot dark tree', 'dark-tree.png', ` body-bg=${bgDark}`);
  await page.goto(`${BASE}/alpha/-/blob/main/src/core.ts`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.codeview span', { timeout: 15000 }).catch(() => undefined);
  await recordShot(page, 'screenshot dark blob', 'dark-blob.png');
  // back to light for copy checks (visual only; clipboard unaffected)
  await page.click('[data-theme-toggle]');
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light', null, { timeout: 10000 }).catch(() => undefined);

  // --- Clipboard: click every copy control type and read back ---
  async function copyCase(label, url, predicateDesc, predicate) {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-copy]', { timeout: 10000 }).catch(() => undefined);
    const values = await page.$$eval('[data-copy]', (els) => els.map((e) => e.getAttribute('data-copy') ?? ''));
    const idx = values.findIndex((v) => predicate(v));
    if (idx < 0) { record(`copy: ${label}`, false, `no matching button among ${values.length}`); return; }
    await page.locator('[data-copy]').nth(idx).click();
    // Condition-based poll (not a fixed sleep): wait until the clipboard
    // actually holds a value satisfying the predicate, or time out.
    const deadline = Date.now() + 5000;
    let text = '';
    while (Date.now() < deadline) {
      text = await page.evaluate(() => navigator.clipboard.readText()).catch((e) => `ERR ${e.message}`);
      if (predicate(text)) break;
      await page.waitForTimeout(100);
    }
    record(`copy: ${label}`, predicate(text), `clipboard=${JSON.stringify(text.slice(0, 120))} (${predicateDesc})`);
  }
  const R = ROOT;
  await copyCase('home root path', `${BASE}/`, `= ${R}`, (v) => v === R);
  await copyCase('home repo worktree path', `${BASE}/`, `= ${R}/alpha`, (v) => v === `${R}/alpha`);
  await copyCase('tree PathBar worktree', `${BASE}/alpha/-/tree/main/`, `= ${R}/alpha`, (v) => v === `${R}/alpha`);
  await copyCase('tree PathBar git dir', `${BASE}/alpha/-/tree/main/`, `= ${R}/alpha/.git`, (v) => v === `${R}/alpha/.git`);
  await copyCase('blob file path', `${BASE}/alpha/-/blob/main/src/core.ts`, `= ${R}/alpha/src/core.ts`, (v) => v === `${R}/alpha/src/core.ts`);
  await copyCase('blob object location', `${BASE}/alpha/-/blob/main/src/core.ts`, `starts loose: ${R}/alpha/.git/objects/`, (v) => v.startsWith(`loose: ${R}/alpha/.git/objects/`));
  await copyCase('blob copy contents', `${BASE}/alpha/-/blob/main/src/core.ts`, `= file contents`, (v) => v === 'export const answer: number = 42;\n');
  await copyCase('commit show command', `${BASE}/alpha/-/commit/${HEAD}`, `= git -C ${R}/alpha show HEAD`, (v) => v === `git -C ${R}/alpha show ${HEAD}`);
  await copyCase('stash show command', `${BASE}/alpha/-/stashes`, `= git -C ... stash show -p stash@{0}`, (v) => v === `git -C ${R}/alpha stash show -p stash@{0}`);
  await copyCase('branch ref storage', `${BASE}/alpha/-/branches`, `under ${R}/alpha/.git/ + refs/heads|packed-refs`, (v) => v.startsWith(`${R}/alpha/.git/`) && (v.includes('/refs/heads/') || v.endsWith('packed-refs')));
  await copyCase('worktree path (worktrees tab)', `${BASE}/alpha/-/worktrees`, `= ${R}/alpha-wt`, (v) => v === `${R}/alpha-wt`);

  // --- Diff viewed checkbox persists ---
  await page.goto(`${BASE}/alpha/-/commit/${HEAD}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.difffile .difftext', { timeout: 15000 }).catch(() => undefined);
  await recordShot(page, 'screenshot commit diff', 'commit-diff.png');
  await page.goto(`${BASE}/alpha/-/commit/${INIT_SHA}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.difffile .difftext span', { timeout: 15000 }).catch(() => undefined);
  const diffSpans = await page.$$eval('.difffile .difftext span', (els) => els.length).catch(() => 0);
  record('diff highlighting spans injected', diffSpans > 0, `${diffSpans} spans in diff text cells on initial commit`);
  await page.goto(`${BASE}/alpha/-/commit/${HEAD}`, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-viewed]', { timeout: 15000 }).catch(() => undefined);
  const box = await page.$('[data-viewed]');
  if (box) {
    await box.check();
    await page.waitForFunction(() => document.querySelector('[data-viewed]')?.checked === true, null, { timeout: 10000 }).catch(() => undefined);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelector('[data-viewed]')?.checked === true, null, { timeout: 10000 }).catch(() => undefined);
    const checked = await page.$eval('[data-viewed]', (e) => e.checked).catch(() => false);
    record('diff viewed checkbox persists', checked, `checked after reload=${checked}`);
  } else record('diff viewed checkbox persists', false, 'no checkbox found');

  // --- JS disabled context ---
  const nojs = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 1400, height: 900 } });
  const np = await nojs.newPage();
  await np.goto(`${BASE}/alpha/-/tree/main/`, { waitUntil: 'domcontentloaded' });
  const nojsText = await np.textContent('body');
  const hasLoad = await np.$eval('a[href*="/_/frag/lastcommits"]', () => true).catch(() => false);
  record('JS-off tree content + Load link', nojsText.includes('README.md') && hasLoad, `loadLink=${hasLoad}`);
  await recordShot(np, 'screenshot JS-off tree', 'nojs-tree.png');
  await nojs.close();
} finally {
  await browser.close();
}
const failed = results.filter((r) => !r.pass);
console.log(`\nTOTAL ${results.length - failed.length}/${results.length} pass, ${failed.length} fail`);
writeFileSync(join(OUT, 'results.json'), JSON.stringify({ base: BASE, root: ROOT, head: HEAD, results }, null, 2));
process.exit(failed.length ? 1 : 0);
