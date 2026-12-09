/** The only place that spawns git. Allowlist, sanitized env, limits. */

export class ReadOnlyViolation extends Error {
  constructor(message: string) { super(message); this.name = 'ReadOnlyViolation'; }
}

/** Target repository for a git invocation. */
export interface GitTarget {
  gitDir: string;
  workTree?: string | null;
}

/** Options for a git invocation. */
export interface ExecOptions {
  timeoutMs?: number;
  maxBytes?: number;
  input?: string | Uint8Array;
}

/** Result of a git invocation (never throws raw spawn errors to pages). */
export interface ExecResult {
  ok: boolean;
  code: number;
  stdout: Uint8Array;
  stderr: string;
  text: string;
}

const ALLOWED = new Set([
  'log', 'show', 'cat-file', 'ls-tree', 'ls-files', 'for-each-ref', 'rev-parse',
  'rev-list', 'merge-base', 'blame', 'diff', 'diff-tree', 'grep', 'status',
  'archive', 'shortlog', 'count-objects', 'check-attr', 'hash-object', 'describe',
  'name-rev', 'var', 'version',
]);

const GLOBAL_PREFIX = [
  '--no-optional-locks',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.untrackedCache=false',
  '-c', 'gc.auto=0',
  '-c', 'maintenance.auto=false',
  '-c', 'core.quotepath=off',
  '-c', 'color.ui=false',
  '-c', 'log.showSignature=false',
];

let globalLimit = 8;
let perRepoLimit = 4;
const runningGlobal = { n: 0 };
const waiters: Array<() => void> = [];
const perRepoRunning = new Map<string, number>();
const perRepoWaiters = new Map<string, Array<() => void>>();
let defaultTimeoutMs = 10000;

/** Configures executor limits (called once at startup). */
export function configureExec(opts: { globalConcurrency: number; perRepoConcurrency: number; timeoutMs: number }): void {
  globalLimit = opts.globalConcurrency;
  perRepoLimit = opts.perRepoConcurrency;
  defaultTimeoutMs = opts.timeoutMs;
}

async function acquire(key: string): Promise<void> {
  while (runningGlobal.n >= globalLimit || (perRepoRunning.get(key) ?? 0) >= perRepoLimit) {
    await new Promise<void>((resolve) => {
      waiters.push(resolve);
    });
  }
  runningGlobal.n++;
  perRepoRunning.set(key, (perRepoRunning.get(key) ?? 0) + 1);
}

function release(key: string): void {
  runningGlobal.n = Math.max(0, runningGlobal.n - 1);
  perRepoRunning.set(key, Math.max(0, (perRepoRunning.get(key) ?? 1) - 1));
  const w = waiters.shift();
  if (w) w();
  const pw = perRepoWaiters.get(key);
  if (pw && pw.length > 0) { const f = pw.shift(); if (f) f(); }
}

/** Sanitized environment for git child processes. */
function gitEnv(): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: process.env.HOME ?? '/root',
    LANG: 'C.UTF-8',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_PAGER: 'cat',
    GIT_ASKPASS: '/bin/false',
    SSH_ASKPASS: '/bin/false',
    GIT_SSH_COMMAND: '/bin/false',
  };
  return env;
}

/** Validates subcommand and flags against the read-only allowlist. */
export function validateGitArgs(args: string[]): void {
  if (args.length === 0) throw new ReadOnlyViolation('Empty git command');
  const sub = args[0];
  // Exact sub-forms.
  if (sub === 'worktree') {
    if (args[1] !== 'list') throw new ReadOnlyViolation(`Forbidden git ${sub} ${args[1] ?? ''}`);
    return;
  }
  if (sub === 'config') {
    const okForms = ['--get', '--get-regexp', '--list'];
    if (!args.some((a) => okForms.includes(a))) throw new ReadOnlyViolation('Forbidden git config form');
    for (const a of args) {
      if (a === '--get' || a === '--get-regexp' || a === '--list') continue;
      if (a.startsWith('-')) throw new ReadOnlyViolation(`Forbidden git config flag ${a}`);
    }
    return;
  }
  if (sub === 'format-patch') {
    if (!args.includes('--stdout')) throw new ReadOnlyViolation('format-patch requires --stdout');
    if (args.includes('-o') || args.some((a) => a.startsWith('--output'))) {
      throw new ReadOnlyViolation('format-patch output directory forbidden');
    }
    return;
  }
  if (!ALLOWED.has(sub)) throw new ReadOnlyViolation(`Forbidden git subcommand: ${sub}`);
  // Per-subcommand denylists.
  const has = (f: string): boolean => args.includes(f);
  const hasPrefix = (p: string): boolean => args.some((a) => a.startsWith(p));
  if (sub === 'hash-object' && (has('-w') || has('--stdin-paths'))) {
    throw new ReadOnlyViolation('hash-object -w forbidden');
  }
  if ((sub === 'diff' || sub === 'log' || sub === 'show' || sub === 'diff-tree') && hasPrefix('--output')) {
    throw new ReadOnlyViolation(`${sub} --output forbidden`);
  }
  if (sub === 'format-patch' && hasPrefix('--output')) {
    throw new ReadOnlyViolation('format-patch --output forbidden');
  }
  if (sub === 'archive' && (has('-o') || hasPrefix('--output') || hasPrefix('--remote'))) {
    throw new ReadOnlyViolation('archive output/remote forbidden');
  }
}

/** Adds always-on safe flags for a subcommand. */
function augmentArgs(args: string[]): string[] {
  const sub = args[0];
  const rest = args.slice(1);
  if (sub === 'diff' || sub === 'diff-tree' || sub === 'log' || sub === 'show' || sub === 'blame') {
    return [sub, '--no-ext-diff', '--no-textconv', ...rest];
  }
  if (sub === 'grep') return [sub, '--no-textconv', ...rest];
  if (sub === 'hash-object') return [sub, '--no-filters', ...rest];
  if (sub === 'status') {
    if (!rest.some((a) => a.startsWith('--porcelain'))) {
      return [sub, '--porcelain=v2', '-z', ...rest];
    }
    return args;
  }
  return args;
}

/** Builds full argv (global prefix + repo targeting + subcommand). */
function buildArgv(target: GitTarget, args: string[]): string[] {
  const out: string[] = ['git', ...GLOBAL_PREFIX, `--git-dir=${target.gitDir}`];
  if (target.workTree) out.push(`--work-tree=${target.workTree}`);
  out.push(...augmentArgs(args));
  return out;
}

/** Runs git read-only; returns typed result instead of throwing spawn errors. */
export async function runGit(target: GitTarget, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
  validateGitArgs(args);
  const argv = buildArgv(target, args);
  const timeoutMs = opts.timeoutMs ?? defaultTimeoutMs;
  const maxBytes = opts.maxBytes ?? 64 * 1024 * 1024;
  await acquire(target.gitDir);
  try {
    const proc = Bun.spawn(argv, {
      env: gitEnv(),
      stdin: opts.input !== undefined ? 'pipe' : 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; proc.kill('SIGKILL'); }, timeoutMs);
    try {
      if (opts.input !== undefined && proc.stdin) {
        const data = typeof opts.input === 'string' ? new TextEncoder().encode(opts.input) : opts.input;
        proc.stdin.write(data);
        proc.stdin.end();
      }
    } catch { /* stdin closed */ }
    const outPromise = collectCapped(proc.stdout, maxBytes);
    const errPromise = new Response(proc.stderr).text().catch(() => '');
    const bytes = await outPromise;
    const stderr = await errPromise;
    const code = await proc.exited;
    clearTimeout(timer);
    const text = new TextDecoder().decode(bytes);
    void timedOut;
    return { ok: code === 0, code, stdout: bytes, stderr, text };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, code: -1, stdout: new Uint8Array(), stderr: msg, text: '' };
  } finally {
    release(target.gitDir);
  }
}

async function collectCapped(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      chunks.push(value.slice(0, Math.max(0, maxBytes - (total - value.length))));
      try { await reader.cancel(); } catch { /* ignore */ }
      break;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total > maxBytes ? maxBytes : total);
  let off = 0;
  for (const c of chunks) { out.set(c.subarray(0, out.length - off), off); off += c.length; if (off >= out.length) break; }
  return out;
}

/** Streams git stdout (for raw/archive); caller must consume the stream. */
export function runGitStream(target: GitTarget, args: string[], timeoutMs?: number): ReadableStream<Uint8Array> {
  validateGitArgs(args);
  const argv = buildArgv(target, args);
  const proc = Bun.spawn(argv, { env: gitEnv(), stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const t = setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* ignore */ } }, timeoutMs ?? 60000);
  proc.exited.then(() => clearTimeout(t)).catch(() => clearTimeout(t));
  return proc.stdout;
}

/** Persistent process handle used by the cat-file pool. */
export interface PersistentProc {
  stdin: { write: (d: Uint8Array) => void; end: () => void };
  stdout: ReadableStream<Uint8Array>;
  kill: () => void;
  exited: Promise<number>;
}

/** Spawns a persistent git process (only used by cat-file pool). */
export function spawnPersistent(target: GitTarget, args: string[]): PersistentProc {
  validateGitArgs(args);
  const argv = buildArgv(target, args);
  const proc = Bun.spawn(argv, { env: gitEnv(), stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' });
  return {
    stdin: {
      write: (d: Uint8Array) => { proc.stdin.write(d); },
      end: () => { proc.stdin.end(); },
    },
    stdout: proc.stdout,
    kill: () => { try { proc.kill('SIGKILL'); } catch { /* ignore */ } },
    exited: proc.exited,
  };
}

/** Checks git version >= 2.44; throws a clear message otherwise. */
export async function checkGitVersion(): Promise<string> {
  const proc = Bun.spawn(['git', '--version'], { stdout: 'pipe', stderr: 'pipe' });
  const text = await new Response(proc.stdout).text();
  await proc.exited;
  const m = /git version (\d+)\.(\d+)\.(\d+)/.exec(text);
  if (!m) throw new Error(`Could not parse git version from: ${text.trim()}`);
  const major = Number(m[1]); const minor = Number(m[2]);
  if (major < 2 || (major === 2 && minor < 44)) {
    throw new Error(`gitshelf requires git >= 2.44 (found ${text.trim()}). Please upgrade git.`);
  }
  return text.trim();
}

/** Opens the browser via xdg-open (the only non-git spawn, kept here). */
export function openBrowser(url: string): void {
  try {
    const proc = Bun.spawn(['xdg-open', url], { stdout: 'ignore', stderr: 'ignore' });
    proc.exited.catch(() => undefined);
  } catch { /* ignore */ }
}
