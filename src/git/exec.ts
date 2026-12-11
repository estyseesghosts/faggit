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
  /** True when stdout was cut off at the byte cap (output is partial). */
  truncated: boolean;
  /** True when the invocation was killed for exceeding the timeout. */
  timedOut: boolean;
}

/** Maximum stderr kept in an ExecResult (the rest is drained and dropped). */
const STDERR_CAP_BYTES = 1024 * 1024;

/** Default byte cap for runGitStream output. */
const STREAM_MAX_BYTES = 1024 * 1024 * 1024;

/**
 * Validates a user-influenced revision argument: rejects empty strings,
 * leading '-' (flag injection) and control characters. Returns the rev.
 */
export function assertSafeRev(rev: string): string {
  if (!rev || rev.startsWith('-') || /[\u0000-\u001f\u007f]/.test(rev)) {
    throw new ReadOnlyViolation('Unsafe revision argument');
  }
  return rev;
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
const waiters: Array<{ key: string; resolve: () => void }> = [];
const perRepoRunning = new Map<string, number>();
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
      waiters.push({ key, resolve });
    });
  }
  runningGlobal.n++;
  perRepoRunning.set(key, (perRepoRunning.get(key) ?? 0) + 1);
}

function release(key: string): void {
  runningGlobal.n = Math.max(0, runningGlobal.n - 1);
  perRepoRunning.set(key, Math.max(0, (perRepoRunning.get(key) ?? 1) - 1));
  // Wake the first waiter whose repo has a free per-repo slot (the global
  // slot just freed guarantees runningGlobal.n < globalLimit unless the
  // limit is zero, in which case no waiter may proceed anyway).
  if (runningGlobal.n >= globalLimit) return;
  const idx = waiters.findIndex((w) => (perRepoRunning.get(w.key) ?? 0) < perRepoLimit);
  if (idx >= 0) {
    const [w] = waiters.splice(idx, 1);
    w.resolve();
  }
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
  // Global denylist: options that can execute code or write files, plus
  // control characters anywhere. Scanning stops at '--' (pathspecs after it
  // are not options), and callers pass pattern values attached (e.g.
  // '-epattern') so legitimate values starting with '-' are not mistaken
  // for flags.
  const DANGEROUS_LONG = new Set(['--open-files-in-pager', '--upload-pack', '--exec', '--output', '--config']);
  for (const a of args.slice(1)) {
    if (a === '--') break;
    if (a.includes('\u0000') || a.includes('\n') || a.includes('\r')) {
      throw new ReadOnlyViolation('Forbidden control character in git argument');
    }
    const eq = a.indexOf('=');
    const name = eq >= 0 ? a.slice(0, eq) : a;
    if (DANGEROUS_LONG.has(name)) {
      throw new ReadOnlyViolation(`Forbidden git option: ${name}`);
    }
    if (a.startsWith('-O')) {
      throw new ReadOnlyViolation('Forbidden git option: -O');
    }
  }
  // Per-subcommand denylists.
  const has = (f: string): boolean => args.includes(f);
  const hasPrefix = (p: string): boolean => args.some((a) => a.startsWith(p));
  if (sub === 'hash-object' && (has('-w') || has('--stdin-paths'))) {
    throw new ReadOnlyViolation('hash-object -w forbidden');
  }
  if ((sub === 'diff' || sub === 'log' || sub === 'show' || sub === 'diff-tree') && hasPrefix('--output')) {
    throw new ReadOnlyViolation(`${sub} --output forbidden`);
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
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const proc = Bun.spawn(argv, {
      env: gitEnv(),
      stdin: opts.input !== undefined ? 'pipe' : 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    timer = setTimeout(() => { timedOut = true; proc.kill('SIGKILL'); }, timeoutMs);
    try {
      if (opts.input !== undefined && proc.stdin) {
        const data = typeof opts.input === 'string' ? new TextEncoder().encode(opts.input) : opts.input;
        proc.stdin.write(data);
        proc.stdin.end();
      }
    } catch { /* stdin closed */ }
    const outPromise = collectCapped(proc.stdout, maxBytes);
    const errPromise = collectCappedText(proc.stderr, STDERR_CAP_BYTES);
    const collected = await outPromise;
    const stderr = await errPromise;
    const code = await proc.exited;
    if (timer) clearTimeout(timer);
    const text = new TextDecoder().decode(collected.bytes);
    const truncated = collected.truncated;
    return { ok: code === 0 && !truncated && !timedOut, code, stdout: collected.bytes, stderr, text, truncated, timedOut };
  } catch (e) {
    if (timer) clearTimeout(timer);
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, code: -1, stdout: new Uint8Array(), stderr: msg, text: '', truncated: false, timedOut };
  } finally {
    release(target.gitDir);
  }
}

async function collectCapped(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let stored = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (stored + value.length > maxBytes) {
      const keep = Math.max(0, maxBytes - stored);
      if (keep > 0) chunks.push(value.slice(0, keep));
      stored += keep;
      truncated = true;
      try { await reader.cancel(); } catch { /* ignore */ }
      break;
    }
    chunks.push(value);
    stored += value.length;
  }
  const out = new Uint8Array(stored);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return { bytes: out, truncated };
}

/** Drains a stream fully (never stalls the producer) but keeps at most cap bytes. */
async function collectCappedText(stream: ReadableStream<Uint8Array>, cap: number): Promise<string> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let stored = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (stored < cap) {
        const keep = Math.min(value.length, cap - stored);
        chunks.push(value.slice(0, keep));
        stored += keep;
      }
      // Beyond the cap the data is drained and discarded.
    }
  } catch { /* stream error: return what was kept */ }
  const all = new Uint8Array(stored);
  let off = 0;
  for (const c of chunks) { all.set(c, off); off += c.length; }
  return new TextDecoder().decode(all);
}

/**
 * Streams git stdout (for raw/archive); caller must consume the stream.
 * Acquires a semaphore slot before spawning, discards stderr (never read,
 * so a chatty git cannot stall on a full pipe), kills the process on
 * timeout/cancel, and errors the stream once maxBytes is exceeded.
 */
export function runGitStream(target: GitTarget, args: string[], timeoutMs?: number, maxBytes?: number): ReadableStream<Uint8Array> {
  validateGitArgs(args);
  const cap = maxBytes ?? STREAM_MAX_BYTES;
  let persistent: PersistentProc | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let acquired = false;
  let released = false;
  let started = false;
  let cancelled = false;
  let total = 0;
  const releaseOnce = (): void => {
    if (acquired && !released) {
      released = true;
      release(target.gitDir);
    }
  };
  const killOnce = (): void => {
    if (persistent) persistent.kill();
  };
  const ensureStarted = async (): Promise<void> => {
    if (started) return;
    started = true;
    await acquire(target.gitDir);
    acquired = true;
    if (cancelled) {
      releaseOnce();
      return;
    }
    persistent = spawnPersistent(target, args);
    reader = persistent.stdout.getReader();
    timer = setTimeout(killOnce, timeoutMs ?? 60000);
    persistent.exited.then(() => {
      if (timer) clearTimeout(timer);
      releaseOnce();
    }).catch(() => {
      if (timer) clearTimeout(timer);
      releaseOnce();
    });
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller): Promise<void> {
      try {
        await ensureStarted();
        if (cancelled) return;
        if (!reader) {
          controller.close();
          return;
        }
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        total += value.length;
        if (total > cap) {
          killOnce();
          controller.error(new Error('git stream exceeded maximum size'));
          return;
        }
        controller.enqueue(value);
      } catch (e) {
        killOnce();
        controller.error(e instanceof Error ? e : new Error(String(e)));
      }
    },
    cancel(): void {
      cancelled = true;
      killOnce();
      if (reader) {
        try { void reader.cancel(); } catch { /* ignore */ }
      }
      releaseOnce();
    },
  });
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
  // stderr is discarded rather than piped: nobody reads it for the pool or
  // streams, and an unread pipe could stall a chatty git process.
  const proc = Bun.spawn(argv, { env: gitEnv(), stdin: 'pipe', stdout: 'pipe', stderr: 'ignore' });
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
