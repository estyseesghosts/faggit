// Manual Definition-of-Done browser checklist (not run by `bun test`).
// Requires Playwright + a running gitshelf server against fixture repos:
//   bun add -d playwright && bunx playwright install chromium
//   bun run src/main.ts --root /tmp/gitshelf-fixtures/root --port 17943 --no-disk-cache
//   GS_BASE=http://127.0.0.1:17943 node test/manual/browser-check.mjs
import { chromium } from 'playwright';
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const BASE = process.env.GS_BASE ?? 'http://127.0.0.1:17943';
const ROOT = process.env.GS_ROOT ?? '/tmp/gitshelf-fixtures/root';
const OUT = process.env.GS_SHOTS ?? '/tmp/opencode/shots';
mkdirSync(OUT, { recursive: true });
const results = [];
function record(name, pass, detail) {
  results.push({ name, pass: Boolean(pass), detail: String(detail ?? '') });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}  ${detail ?? ''}`);
}
function sha256File(p) { return createHash('sha256').update(readFileSync(p)).digest('hex').slice(0, 16); }
async function shot(page, name) {
  const p = join(OUT, name);
  await page.screenshot({ path: p, fullPage: false });
  return `${name} sha256:${sha256File(p)}`;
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
  record('screenshot light tree', true, await shot(page, 'light-tree.png'));

  // --- Lazy fragment loads with JS on ---
  await page.evaluate(() => document.querySelector('.fragwrap')?.scrollIntoView());
  await page.waitForSelector('.fragwrap .tablerow', { timeout: 15000 });
  record('last-commit fragment loaded', true, 'rows appeared in .fragwrap');
  record('screenshot light tree after fragments', true, await shot(page, 'light-tree-frag.png'));

  // --- Syntax highlighting applied in browser ---
  await page.goto(`${BASE}/alpha/-/blob/main/src/core.ts`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);
  const hlCount = await page.$$eval('.codeview span', (els) => els.length).catch(() => 0);
  record('hljs spans injected', hlCount > 0, `${hlCount} spans in code view`);
  record('screenshot light blob', true, await shot(page, 'light-blob.png'));

  // --- File finder (t) ---
  await page.keyboard.press('t');
  await page.waitForSelector('#finder-modal:not([hidden])', { timeout: 10000 });
  await page.fill('#finder-input', 'core.ts');
  await page.waitForTimeout(800);
  record('screenshot finder', true, await shot(page, 'finder.png'));
  const finderText = await page.textContent('#finder-results');
  await page.keyboard.press('Enter');
  await page.waitForURL(/\/-\/blob\//, { timeout: 10000 });
  record('finder Enter opens file', page.url().includes('core'), page.url());

  // --- Theme toggle to dark + persistence across reload ---
  await page.goto(`${BASE}/alpha/-/tree/main/`, { waitUntil: 'domcontentloaded' });
  await page.click('[data-theme-toggle]');
  await page.waitForTimeout(300);
  const theme1 = await page.getAttribute('html', 'data-theme');
  await page.reload({ waitUntil: 'domcontentloaded' });
  const theme2 = await page.getAttribute('html', 'data-theme');
  const storedTheme = await page.evaluate(() => localStorage.getItem('gitshelf-theme'));
  record('theme toggle to dark + persists', theme1 === 'dark' && theme2 === 'dark' && storedTheme === 'dark', `after=${theme1} reload=${theme2} stored=${storedTheme}`);
  const bgDark = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  record('screenshot dark tree', true, `${await shot(page, 'dark-tree.png')} body-bg=${bgDark}`);
  await page.goto(`${BASE}/alpha/-/blob/main/src/core.ts`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1000);
  record('screenshot dark blob', true, await shot(page, 'dark-blob.png'));
  // back to light for copy checks (visual only; clipboard unaffected)
  await page.click('[data-theme-toggle]');

  // --- Clipboard: click every copy control type and read back ---
  async function copyCase(label, url, predicateDesc, predicate) {
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(600);
    const values = await page.$$eval('[data-copy]', (els) => els.map((e) => e.getAttribute('data-copy') ?? ''));
    const idx = values.findIndex((v) => predicate(v));
    if (idx < 0) { record(`copy: ${label}`, false, `no matching button among ${values.length}`); return; }
    await page.locator('[data-copy]').nth(idx).click();
    await page.waitForTimeout(300);
    const text = await page.evaluate(() => navigator.clipboard.readText()).catch((e) => `ERR ${e.message}`);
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
  await page.waitForTimeout(800);
  record('screenshot commit diff', true, await shot(page, 'commit-diff.png'));
  await page.goto(`${BASE}/alpha/-/commit/${INIT_SHA}`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1200);
  const diffSpans = await page.$$eval('.difffile .difftext span', (els) => els.length).catch(() => 0);
  record('diff highlighting spans injected', diffSpans > 0, `${diffSpans} spans in diff text cells on initial commit`);
  await page.goto(`${BASE}/alpha/-/commit/${HEAD}`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(800);
  const box = await page.$('[data-viewed]');
  if (box) {
    await box.check();
    await page.waitForTimeout(200);
    await page.reload({ waitUntil: 'domcontentloaded' });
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
  record('screenshot JS-off tree', true, await shot(np, 'nojs-tree.png'));
  await nojs.close();
} finally {
  await browser.close();
}
const failed = results.filter((r) => !r.pass);
console.log(`\nTOTAL ${results.length - failed.length}/${results.length} pass, ${failed.length} fail`);
writeFileSync(join(OUT, 'results.json'), JSON.stringify({ base: BASE, root: ROOT, head: HEAD, results }, null, 2));
process.exit(failed.length ? 1 : 0);
