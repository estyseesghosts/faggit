#!/usr/bin/env bun
/** Entry point: arg parsing, version checks, startup, Bun.serve. */
import { realpath } from 'node:fs/promises';
import { watch } from 'node:fs';
import { join } from 'node:path';
import type { AppState } from './context';
import { loadConfig, HELP } from './config';
import { checkGitVersion, configureExec, openBrowser } from './git/exec';
import { discover } from './git/discover';
import { handleRequest } from './http/router';
import { LruCache, saveWarmSummaries, loadWarmEntries } from './cache';
import { globalEmail } from './render/pages/home';

async function buildClientJs(): Promise<string> {
  const entry = join(import.meta.dir, 'public', 'app.ts');
  const result = await Bun.build({ entrypoints: [entry], target: 'browser', format: 'iife', minify: true });
  if (!result.success) throw new Error(result.logs.map((l) => l.message).join('\n'));
  const blob = result.outputs[0];
  if (!blob) throw new Error('Client build produced no output');
  return await blob.text();
}

async function buildHljsJs(): Promise<string> {
  const entry = join(import.meta.dir, 'public', 'hljs-entry.ts');
  const result = await Bun.build({ entrypoints: [entry], target: 'browser', format: 'iife', minify: true });
  if (!result.success) {
    // Fallback: serve vendored common build if present.
    const candidates = ['node_modules/highlight.js/lib/browser/highlight.min.js', 'node_modules/highlight.js/lib/common.js'];
    for (const c of candidates) {
      try { return await Bun.file(join(process.cwd(), c)).text(); } catch { /* next */ }
    }
    throw new Error(result.logs.map((l) => l.message).join('\n'));
  }
  const blob = result.outputs[0];
  if (!blob) throw new Error('HLJS build produced no output');
  return await blob.text();
}

async function hashOf(text: string): Promise<string> {
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(text);
  return hasher.digest('hex').slice(0, 12);
}

async function hashBytesOf(bytes: Uint8Array): Promise<string> {
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(bytes);
  return hasher.digest('hex');
}

/** Creates app state. */
export async function createState(rootArg?: string): Promise<AppState> {
  const argv = process.argv.slice(2);
  const config = await loadConfig(argv);
  if (rootArg) config.root = rootArg;
  configureExec({ globalConcurrency: config.maxGitConcurrency, perRepoConcurrency: 4, timeoutMs: config.gitTimeoutMs });
  try { config.root = await realpath(config.root); } catch { /* discover will surface */ }
  const [appJs, hljsJs] = await Promise.all([buildClientJs(), buildHljsJs()]);
  const pub = join(import.meta.dir, 'public');
  // Fail fast on missing assets instead of silently serving empty CSS/SVG.
  const readPub = async (name: string): Promise<string> => {
    const path = join(pub, name);
    const file = Bun.file(path);
    if (!(await file.exists())) throw new Error(`Missing public asset: ${name} (expected at ${path})`);
    return await file.text();
  };
  const [appCss, hljsCss, iconsSvg] = await Promise.all([readPub('app.css'), readPub('hljs.css'), readPub('icons.svg')]);
  // Fonts are binary: same fail-fast, read as bytes instead of text.
  const readPubBytes = async (name: string): Promise<Uint8Array> => {
    const path = join(pub, name);
    const file = Bun.file(path);
    if (!(await file.exists())) throw new Error(`Missing public asset: ${name} (expected at ${path})`);
    return new Uint8Array(await file.arrayBuffer());
  };
  const [geistSans, geistMono] = await Promise.all([
    readPubBytes('fonts/Geist-VariableFont_wght.ttf'),
    readPubBytes('fonts/GeistMono-VariableFont_wght.ttf'),
  ]);
  const fonts: Record<string, Uint8Array> = {
    'geist-sans.ttf': geistSans,
    'geist-mono.ttf': geistMono,
  };
  // Include each font's digest in the hash so changing a font busts cached assets.
  const fontDigests = await Promise.all(
    Object.entries(fonts).map(async ([name, bytes]) => `${name}:${await hashBytesOf(bytes)}`),
  );
  const staticHash = await hashOf([appJs, hljsJs, appCss, hljsCss, iconsSvg, ...fontDigests].join('\n'));
  const email = await globalEmail();
  const meEmails = [...config.me];
  if (email && !meEmails.map((e) => e.toLowerCase()).includes(email.toLowerCase())) meEmails.push(email);
  const state: AppState = {
    config, repos: [], byId: new Map(), byWorktree: new Map(),
    cache: new LruCache<unknown>(256 * 1024 * 1024),
    fingerprintMemo: new Map(),
    lastScan: new Date(0), appJs, hljsJs, appCss, hljsCss, iconsSvg, fonts, staticHash,
    meEmails, scanCount: 0,
  };
  return state;
}

/** Starts server; exported for tests. */
export async function startServer(state?: AppState): Promise<{ server: ReturnType<typeof Bun.serve>; state: AppState; close: () => Promise<void> }> {
  const st = state ?? (await createState());
  const gitVersion = await checkGitVersion();
  console.log(`gitshelf 0.1.0`);
  console.log(gitVersion);
  console.log(`Root: ${st.config.root}`);
  const t0 = Date.now();
  await discover(st);
  const byKind = new Map<string, number>();
  for (const r of st.repos) byKind.set(r.kind, (byKind.get(r.kind) ?? 0) + 1);
  console.log(`Found ${st.repos.length} repositories (${[...byKind.entries()].map(([k, v]) => `${k}: ${v}`).join(', ') || 'none'}) in ${Date.now() - t0}ms`);
  // Warm cache load: summary/activity keys embed the repo fingerprint, so
  // stale entries simply miss on lookup (validated by fingerprint at use time).
  if (!st.config.noDiskCache) {
    const warm = await loadWarmEntries(st.config.cacheDir);
    for (const item of [...warm.summaries, ...warm.activity]) st.cache.set(item.key, item.value, item.bytes);
    if (warm.summaries.length + warm.activity.length > 0) {
      console.log(`Loaded ${warm.summaries.length} warm repo summaries and ${warm.activity.length} activity entries from disk cache`);
    }
  }
  let server: ReturnType<typeof Bun.serve>;
  try {
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: st.config.port,
      idleTimeout: 120,
      async fetch(req) {
        const resp = await handleRequest(st, req);
        if (req.method === 'HEAD') return new Response(null, { status: resp.status, headers: resp.headers });
        return resp;
      },
      error(err) {
        return new Response(`Internal error: ${err.message}`, { status: 500 });
      },
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`Failed to start on 127.0.0.1:${st.config.port} — is the port already in use? (${msg})`);
  }
  // With port 0 the OS picks the port; record it so the Host check can
  // enforce it (checkRequest treats 0 as "unknown" and skips the check).
  if (server.port !== undefined) st.config.port = server.port;
  console.log(`Serving at http://127.0.0.1:${server.port}/`);
  if (st.config.open) openBrowser(`http://127.0.0.1:${server.port}/`);
  // Rescan interval + fs.watch debounce. Every handle is stored so close()
  // can tear this instance down instead of accumulating timers/watchers/
  // signal listeners on each startServer() call.
  const saveWarm = async (): Promise<void> => {
    if (st.config.noDiskCache) return;
    try {
      await saveWarmSummaries(st.config.cacheDir, st.cache);
    } catch { /* ignore */ }
  };
  let rescanTimer: ReturnType<typeof setTimeout> | null = null;
  function scheduleRescan(): void {
    if (rescanTimer) clearTimeout(rescanTimer);
    rescanTimer = setTimeout(() => { void discover(st).catch(() => undefined); }, 2000);
  }
  let interval: ReturnType<typeof setInterval> | null = null;
  if (st.config.rescanInterval > 0) {
    interval = setInterval(() => {
      void discover(st)
        .then(() => saveWarm())
        .catch(() => undefined);
    }, st.config.rescanInterval * 1000);
  }
  let watcher: ReturnType<typeof watch> | null = null;
  try {
    watcher = watch(st.config.root, { recursive: false }, () => {
      scheduleRescan();
    });
    watcher.on('error', () => undefined);
  } catch { watcher = null; /* watch unavailable */ }
  let closed = false;
  function onSignal(): void {
    void saveWarm()
      .catch(() => undefined)
      .finally(() => { void close().finally(() => process.exit(0)); });
  }
  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    if (interval) { clearInterval(interval); interval = null; }
    if (rescanTimer) { clearTimeout(rescanTimer); rescanTimer = null; }
    if (watcher) { watcher.close(); watcher = null; }
    try { await server.stop(); } catch { /* already stopped */ }
  }
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  return { server, state: st, close };
}

/** CLI entry. */
async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(HELP);
    return;
  }
  try {
    await startServer();
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}

if (import.meta.main) {
  void main();
}
