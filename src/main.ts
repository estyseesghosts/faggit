#!/usr/bin/env bun
/** Entry point: arg parsing, version checks, startup, Bun.serve. */
import { realpath } from 'node:fs/promises';
import { watch } from 'node:fs';
import { join, dirname } from 'node:path';
import type { AppState } from './context';
import { loadConfig, HELP } from './config';
import { checkGitVersion, configureExec, openBrowser } from './git/exec';
import { discover } from './git/discover';
import { handleRequest } from './http/router';
import { LruCache, saveWarmCache, loadWarmCache } from './cache';
import { globalEmail } from './render/pages/home';

async function buildClientJs(): Promise<string> {
  const entry = join(import.meta.dir, 'public', 'app.ts');
  const result = await Bun.build({ entrypoints: [entry], target: 'browser', minify: true });
  if (!result.success) throw new Error(result.logs.map((l) => l.message).join('\n'));
  const blob = result.outputs[0];
  if (!blob) throw new Error('Client build produced no output');
  return await blob.text();
}

async function buildHljsJs(): Promise<string> {
  const entry = join(import.meta.dir, 'public', 'hljs-entry.ts');
  const result = await Bun.build({ entrypoints: [entry], target: 'browser', minify: true });
  if (!result.success) {
    // Fallback: serve vendored common build if present.
    const candidates = ['node_modules/highlight.js/lib/browser/highlight.min.js', 'node_modules/highlight.js/lib/common.js'];
    for (const c of candidates) {
      try { return await Bun.file(join(process.cwd(), c)).text(); } catch { /* next */ }
    }
    throw new Error(result.logs.map((l) => l.message).join('\n'));
  }
  const blob = result.outputs[0];
  if (!blob) return '';
  return await blob.text();
}

async function hashOf(text: string): Promise<string> {
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(text);
  return hasher.digest('hex').slice(0, 12);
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
  const readPub = async (name: string): Promise<string> => { try { return await Bun.file(join(pub, name)).text(); } catch { return ''; } };
  const [appCss, hljsCss, iconsSvg] = await Promise.all([readPub('app.css'), readPub('hljs.css'), readPub('icons.svg')]);
  const staticHash = await hashOf(appJs + hljsJs + appCss + hljsCss);
  const email = await globalEmail();
  const meEmails = [...config.me];
  if (email && !meEmails.map((e) => e.toLowerCase()).includes(email.toLowerCase())) meEmails.push(email);
  const state: AppState = {
    config, repos: [], byId: new Map(), byWorktree: new Map(),
    cache: new LruCache<unknown>(256 * 1024 * 1024),
    fingerprintMemo: new Map(), statusMemo: new Map(),
    lastScan: new Date(0), appJs, hljsJs, appCss, hljsCss, iconsSvg, staticHash,
    meEmails, scanCount: 0,
  };
  return state;
}

/** Starts server; exported for tests. */
export async function startServer(state?: AppState): Promise<{ server: ReturnType<typeof Bun.serve>; state: AppState }> {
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
  // Warm cache load (validated by fingerprint at summary time; loaded entries keyed with fingerprint suffix).
  if (!st.config.noDiskCache) {
    const warm = await loadWarmCache(st.config.cacheDir, 'warm.json');
    if (warm && typeof warm === 'object') {
      const rec = warm as Record<string, unknown>;
      const summaries = rec['summaries'];
      if (Array.isArray(summaries)) {
        for (const item of summaries as Array<{ key: string; value: unknown }>) {
          if (item && typeof item.key === 'string') st.cache.set(item.key, item.value, 1024);
        }
      }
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
  console.log(`Serving at http://127.0.0.1:${server.port}/`);
  if (st.config.open) openBrowser(`http://127.0.0.1:${server.port}/`);
  // Rescan interval + fs.watch debounce.
  if (st.config.rescanInterval > 0) {
    setInterval(() => { void discover(st).catch(() => undefined); }, st.config.rescanInterval * 1000);
  }
  try {
    const watcher = watch(st.config.root, { recursive: false }, () => {
      // Debounced rescan handled by timeout below.
      scheduleRescan();
    });
    watcher.on('error', () => undefined);
  } catch { /* watch unavailable */ }
  let rescanTimer: ReturnType<typeof setTimeout> | null = null;
  function scheduleRescan(): void {
    if (rescanTimer) clearTimeout(rescanTimer);
    rescanTimer = setTimeout(() => { void discover(st).catch(() => undefined); }, 2000);
  }
  const saveWarm = async (): Promise<void> => {
    if (st.config.noDiskCache) return;
    try {
      // Persist only summary-shaped entries currently cached is not enumerable; persist repo list + scan time as warm marker.
      await saveWarmCache(st.config.cacheDir, 'warm.json', { repos: st.repos.map((r) => r.id), lastScan: st.lastScan.toISOString(), dir: dirname(st.config.cacheDir) });
    } catch { /* ignore */ }
  };
  process.on('SIGINT', () => { void saveWarm().finally(() => process.exit(0)); });
  process.on('SIGTERM', () => { void saveWarm().finally(() => process.exit(0)); });
  return { server, state: st };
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
