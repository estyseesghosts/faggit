/** The only place that spawns jj. Read-only allowlist, sanitized env, limits. */

export class ReadOnlyViolation extends Error {
  constructor(message: string) { super(message); this.name = 'ReadOnlyViolation'; }
}

/** Options for a jj invocation. */
export interface JjRunOptions {
  timeoutMs?: number;
  maxBytes?: number;
}

/** Result of a jj invocation (never throws raw spawn errors to pages). */
export interface JjResult {
  ok: boolean;
  code: number;
  text: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

/** Maximum stderr kept in a JjResult (the rest is drained and dropped). */
const STDERR_CAP_BYTES = 1024 * 1024;

/** Default byte cap for runJj output. */
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

const SIMPLE_ALLOWED = new Set([
  'version', 'root', 'log', 'show', 'diff', 'status', 'evolog', 'interdiff', 'help',
]);

const SUB_ALLOWED = new Map<string, Set<string>>([
  ['file', new Set(['list', 'show', 'annotate', 'search'])],
  ['bookmark', new Set(['list'])],
  ['tag', new Set(['list'])],
  ['op', new Set(['log', 'show', 'diff'])],
  ['operation', new Set(['log', 'show', 'diff'])],
  ['workspace', new Set(['list', 'root'])],
  ['config', new Set(['list', 'get'])],
]);

const DANGEROUS_LONG = new Set([
  '--config', '--config-file', '--ignore-immutable', '--interactive', '--tool',
  '--editor', '--at-op', '--at-operation', '--repository',
]);

// Short options that take a value: in a short cluster, everything after one
// of these is its value, not more flags (so `-T<template>` is not scanned
// for `-i`/`-R` letters inside the attached template).
const SHORT_VALUE_OPTS = new Set(['-n', '-T', '-r', '-f', '-t', '-R']);

let running = 0;
const waiters: Array<() => void> = [];
const MAX_CONCURRENT = 8;
let defaultTimeoutMs = 10000;

async function acquire(): Promise<void> {
  while (running >= MAX_CONCURRENT) {
    await new Promise<void>((resolve) => { waiters.push(resolve); });
  }
  running++;
}

function release(): void {
  running = Math.max(0, running - 1);
  const next = waiters.shift();
  if (next) next();
}

/** Sanitized environment for jj child processes. */
function jjEnv(): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: process.env.HOME ?? '/root',
    LANG: 'C.UTF-8',
    JJ_EDITOR: 'true',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_PAGER: 'cat',
    GIT_ASKPASS: '/bin/false',
    SSH_ASKPASS: '/bin/false',
    GIT_SSH_COMMAND: '/bin/false',
  };
}

/** True if a short-option cluster token contains `-i` or `-R`. */
function shortClusterHasDangerousFlag(arg: string): boolean {
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length < 2) return false;
  for (let i = 1; i < arg.length; i++) {
    const ch = arg[i];
    if (ch === 'i' || ch === 'R') return true;
    if (!ch || !/[A-Za-z]/.test(ch)) return false;
    if (SHORT_VALUE_OPTS.has(`-${ch}`)) return false;
  }
  return false;
}

/** Validates subcommand and flags against the read-only allowlist. */
export function validateJjArgs(args: string[]): void {
  if (args.length === 0) throw new ReadOnlyViolation('Empty jj command');
  for (const a of args) {
    if (/[\u0000-\u001f\u007f]/.test(a)) {
      throw new ReadOnlyViolation('Forbidden control character in jj argument');
    }
  }
  const sub = args[0];
  // Global denylist (scanning stops at '--', whose following args are
  // filesets/paths, not options). We always prepend our own `-R <root>`,
  // so a caller-supplied `-R`/`--repository` would be ambiguous at best.
  for (const a of args.slice(1)) {
    if (a === '--') break;
    const eq = a.indexOf('=');
    const name = eq >= 0 ? a.slice(0, eq) : a;
    if (DANGEROUS_LONG.has(name)) {
      throw new ReadOnlyViolation(`Forbidden jj option: ${name}`);
    }
    if (a === '-R' || a === '--repository' || a.startsWith('--repository=') ||
      a.startsWith('-R/') || a.startsWith('-R.')) {
      throw new ReadOnlyViolation('Forbidden jj option: -R/--repository');
    }
    if (shortClusterHasDangerousFlag(a)) {
      throw new ReadOnlyViolation('Forbidden jj option: -i/-R');
    }
    if (a === '-i' || a.startsWith('--interactive')) {
      throw new ReadOnlyViolation('Forbidden jj option: -i/--interactive');
    }
  }
  if (sub === '--version' || sub === '-V') return;
  if (SIMPLE_ALLOWED.has(sub)) return;
  if (sub === 'git') {
    if (args[1] === 'root') return;
    if (args[1] === 'remote' && args[2] === 'list') return;
    throw new ReadOnlyViolation(`Forbidden jj git ${args[1] ?? ''} ${args[2] ?? ''}`.trim());
  }
  const allowedSubs = SUB_ALLOWED.get(sub);
  if (allowedSubs) {
    if (args[1] !== undefined && allowedSubs.has(args[1])) return;
    throw new ReadOnlyViolation(`Forbidden jj ${sub} ${args[1] ?? ''}`.trim());
  }
  throw new ReadOnlyViolation(`Forbidden jj subcommand: ${sub}`);
}

/** Builds full argv (always-on read-only globals + subcommand). */
function buildArgv(root: string, args: string[]): string[] {
  return [
    'jj', '--ignore-working-copy', '--no-pager', '--color=never', '--quiet', '-R', root,
    ...args,
  ];
}

/** Runs jj read-only; returns typed result instead of throwing spawn errors. */
export async function runJj(root: string, args: string[], opts: JjRunOptions = {}): Promise<JjResult> {
  validateJjArgs(args);
  if (!root || /[\u0000-\u001f\u007f]/.test(root)) {
    throw new ReadOnlyViolation('Invalid jj repository root');
  }
  const argv = buildArgv(root, args);
  const timeoutMs = opts.timeoutMs ?? defaultTimeoutMs;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  await acquire();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const proc = Bun.spawn(argv, {
      env: jjEnv(),
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    timer = setTimeout(() => { timedOut = true; proc.kill('SIGKILL'); }, timeoutMs);
    const outPromise = collectCapped(proc.stdout, maxBytes);
    const errPromise = collectCappedText(proc.stderr, STDERR_CAP_BYTES);
    const collected = await outPromise;
    const stderr = await errPromise;
    const code = await proc.exited;
    if (timer) clearTimeout(timer);
    const text = new TextDecoder().decode(collected.bytes);
    const truncated = collected.truncated;
    return { ok: code === 0 && !truncated && !timedOut, code, text, stderr, timedOut, truncated };
  } catch (e) {
    if (timer) clearTimeout(timer);
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, code: -1, text: '', stderr: msg, timedOut, truncated: false };
  } finally {
    release();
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

let availablePromise: Promise<string | null> | null = null;

async function probeJjVersion(): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const proc = Bun.spawn(['jj', '--version'], {
      env: jjEnv(),
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    });
    timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* ignore */ } }, 5000);
    const [text, code] = await Promise.all([
      new Response(proc.stdout).text(),
      proc.exited,
    ]);
    if (timer) clearTimeout(timer);
    // Drain stderr so a chatty jj cannot stall on a full pipe.
    try { await new Response(proc.stderr).text(); } catch { /* ignore */ }
    if (code !== 0) return null;
    const m = /jj\s+(\S+)/.exec(text);
    return m && m[1] ? m[1] : null;
  } catch {
    if (timer) clearTimeout(timer);
    return null;
  }
}

/** Returns the jj version string, or null when jj is unavailable (cached). */
export function jjAvailable(): Promise<string | null> {
  if (!availablePromise) availablePromise = probeJjVersion();
  return availablePromise;
}
