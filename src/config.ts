/** Configuration loading and CLI parsing. */
import { homedir } from 'node:os';

export interface Config {
  root: string;
  port: number;
  depth: number;
  ignore: string[];
  rescanInterval: number;
  me: string[];
  editorUrl: string;
  hostMap: Record<string, string>;
  archived: string[];
  cacheDir: string;
  noDiskCache: boolean;
  configFile: string;
  open: boolean;
  maxBlobBytes: number;
  maxDiffBytes: number;
  gitTimeoutMs: number;
  maxGitConcurrency: number;
}

export const DEFAULT_IGNORE: string[] = [
  'node_modules', '.cache', '.venv', 'venv', '__pycache__', 'target',
  'dist', 'build', '.next', '.nuxt', '.gradle', '.m2', '.terraform',
];

export const HELP = `gitshelf — local read-only Git repository explorer

Usage: gitshelf [options]
  --root <dir>            default ~/workdir
  --port <n>              default 7777 (fails clearly if in use)
  --depth <n>             default 6
  --ignore <glob>         repeatable
  --rescan-interval <s>   default 60
  --me <email>            repeatable, extra emails for "Mine"/heatmap
  --editor-url <tmpl>     e.g. vscode://file{path}:{line}
  --host-map <host=type>  repeatable (github|gitlab|bitbucket|gitea|sourcehut|azure)
  --archived <glob>       repeatable, marks repos archived
  --cache-dir <dir> / --no-disk-cache
  --config <file>         JSON with the same keys; default ~/.config/gitshelf/config.json
  --open                  open the browser via xdg-open after start
  --help                  show this help
`;

/** Returns default configuration. */
export function defaultConfig(): Config {
  // Prefer $HOME, else the passwd-entry home; never assume /root. When no
  // home is known at all, fall back to paths relative to the cwd.
  const home = process.env.HOME || homedir();
  const underHome = (rel: string): string => (home ? `${home}/${rel}` : rel);
  return {
    root: underHome('workdir'),
    port: 7777,
    depth: 6,
    ignore: [...DEFAULT_IGNORE],
    rescanInterval: 60,
    me: [],
    editorUrl: '',
    hostMap: {},
    archived: [],
    cacheDir: underHome('.cache/gitshelf'),
    noDiskCache: false,
    configFile: underHome('.config/gitshelf/config.json'),
    open: false,
    maxBlobBytes: 2 * 1024 * 1024,
    maxDiffBytes: 512 * 1024,
    gitTimeoutMs: 10000,
    maxGitConcurrency: 8,
  };
}

type JsonRecord = Record<string, unknown>;

/** Validated string->string record; entries with non-string values are dropped. */
function stringRecord(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string' && v !== '') out[k] = v;
  }
  return out;
}

/** Applies known JSON keys onto config. */
function applyJson(cfg: Config, data: JsonRecord): void {
  const str = (k: string): string | undefined => {
    const v = data[k];
    return typeof v === 'string' ? v : undefined;
  };
  const num = (k: string): number | undefined => {
    const v = data[k];
    return typeof v === 'number' ? v : undefined;
  };
  const arr = (k: string): string[] | undefined => {
    const v = data[k];
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined;
  };
  const root = str('root'); if (root) cfg.root = root;
  const port = num('port'); if (port !== undefined) cfg.port = port;
  const depth = num('depth'); if (depth !== undefined) cfg.depth = depth;
  const ignore = arr('ignore'); if (ignore) cfg.ignore = ignore;
  const rescanInterval = num('rescanInterval'); if (rescanInterval !== undefined) cfg.rescanInterval = rescanInterval;
  const rescanIntervalAlt = num('rescan-interval'); if (rescanIntervalAlt !== undefined) cfg.rescanInterval = rescanIntervalAlt;
  const me = arr('me'); if (me) cfg.me = me;
  const editorUrl = str('editorUrl'); if (editorUrl) cfg.editorUrl = editorUrl;
  const editorUrlAlt = str('editor-url'); if (editorUrlAlt) cfg.editorUrl = editorUrlAlt;
  const archived = arr('archived'); if (archived) cfg.archived = archived;
  const cacheDir = str('cacheDir'); if (cacheDir) cfg.cacheDir = cacheDir;
  const cacheDirAlt = str('cache-dir'); if (cacheDirAlt) cfg.cacheDir = cacheDirAlt;
  const maxBlobBytes = num('maxBlobBytes'); if (maxBlobBytes !== undefined) cfg.maxBlobBytes = maxBlobBytes;
  const maxDiffBytes = num('maxDiffBytes'); if (maxDiffBytes !== undefined) cfg.maxDiffBytes = maxDiffBytes;
  const gitTimeoutMs = num('gitTimeoutMs'); if (gitTimeoutMs !== undefined) cfg.gitTimeoutMs = gitTimeoutMs;
  const maxGitConcurrency = num('maxGitConcurrency'); if (maxGitConcurrency !== undefined) cfg.maxGitConcurrency = maxGitConcurrency;
  if (data['noDiskCache'] === true || data['no-disk-cache'] === true) cfg.noDiskCache = true;
  if (data['open'] === true) cfg.open = true;
  const hostMap = stringRecord(data['hostMap']);
  if (hostMap) cfg.hostMap = { ...hostMap };
  const hosts = stringRecord(data['hosts']);
  if (hosts) Object.assign(cfg.hostMap, hosts);
}

/** Parses CLI args into a Config merged over file config and defaults. */
export async function loadConfig(argv: string[]): Promise<Config> {
  const cfg = defaultConfig();
  // Find explicit --config first.
  let configFile = cfg.configFile;
  let explicitConfig = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config') {
      const v = argv[i + 1];
      if (v !== undefined && !v.startsWith('--')) {
        configFile = v;
        explicitConfig = true;
      }
    }
  }
  cfg.configFile = configFile;
  // A missing default config is fine; a missing explicit one, an unreadable
  // file, malformed JSON, or a non-object document are errors (distinguishable
  // from "no config").
  const configBlob = Bun.file(configFile);
  if (await configBlob.exists()) {
    let text: string;
    try {
      text = await configBlob.text();
    } catch (err) {
      throw new Error(`Failed to read config file ${configFile}: ${err instanceof Error ? err.message : String(err)}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new Error(`Invalid JSON in config file ${configFile}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Invalid config in ${configFile}: expected a JSON object`);
    }
    applyJson(cfg, parsed as JsonRecord);
  } else if (explicitConfig) {
    throw new Error(`Config file not found: ${configFile}`);
  }
  const next = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--') || v === '-h') throw new Error(`Missing value for ${flag}`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--root': cfg.root = next(i, a); i++; break;
      case '--port': cfg.port = Number(next(i, a)); i++; break;
      case '--depth': cfg.depth = Number(next(i, a)); i++; break;
      case '--rescan-interval': cfg.rescanInterval = Number(next(i, a)); i++; break;
      case '--ignore': cfg.ignore.push(next(i, a)); i++; break;
      case '--me': cfg.me.push(next(i, a)); i++; break;
      case '--editor-url': cfg.editorUrl = next(i, a); i++; break;
      case '--archived': cfg.archived.push(next(i, a)); i++; break;
      case '--cache-dir': cfg.cacheDir = next(i, a); i++; break;
      case '--config': next(i, a); i++; break;
      case '--no-disk-cache': cfg.noDiskCache = true; break;
      case '--open': cfg.open = true; break;
      case '--host-map': {
        const v = next(i, a); i++;
        const eq = v.indexOf('=');
        if (eq <= 0 || eq === v.length - 1) throw new Error(`Invalid --host-map: ${v} (expected host=type)`);
        cfg.hostMap[v.slice(0, eq)] = v.slice(eq + 1);
        break;
      }
      case '--help': case '-h': break;
      default:
        if (a.startsWith('-')) throw new Error(`Unknown flag: ${a}`);
        throw new Error(`Unexpected argument: ${a}`);
    }
  }
  if (!Number.isInteger(cfg.port) || cfg.port < 0 || cfg.port > 65535) throw new Error(`Invalid --port: ${cfg.port}`);
  if (!Number.isInteger(cfg.depth) || cfg.depth < 0) throw new Error(`Invalid --depth: ${cfg.depth}`);
  if (!Number.isFinite(cfg.rescanInterval) || cfg.rescanInterval < 0) throw new Error(`Invalid --rescan-interval: ${cfg.rescanInterval}`);
  if (!Number.isFinite(cfg.maxBlobBytes) || cfg.maxBlobBytes < 0) throw new Error(`Invalid maxBlobBytes: ${cfg.maxBlobBytes}`);
  if (!Number.isFinite(cfg.maxDiffBytes) || cfg.maxDiffBytes < 0) throw new Error(`Invalid maxDiffBytes: ${cfg.maxDiffBytes}`);
  if (!Number.isFinite(cfg.gitTimeoutMs) || cfg.gitTimeoutMs < 0) throw new Error(`Invalid gitTimeoutMs: ${cfg.gitTimeoutMs}`);
  if (!Number.isInteger(cfg.maxGitConcurrency) || cfg.maxGitConcurrency < 1) throw new Error(`Invalid maxGitConcurrency: ${cfg.maxGitConcurrency}`);
  return cfg;
}

/** Converts a simple glob (with *, ?) to a RegExp anchored full match. */
export function globToRegExp(glob: string): RegExp {
  let out = '';
  for (const ch of glob) {
    if (ch === '*') out += '[^/]*';
    else if (ch === '?') out += '[^/]';
    else out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

/** Compiled-glob cache (patterns repeat on every scan); bounded. */
const globCache = new Map<string, RegExp>();

function cachedGlobToRegExp(glob: string): RegExp {
  const hit = globCache.get(glob);
  if (hit) return hit;
  if (globCache.size >= 512) globCache.clear();
  const re = globToRegExp(glob);
  globCache.set(glob, re);
  return re;
}

/** Tests a path/name against ignore globs and exact dir names. */
export function matchesIgnore(name: string, relPath: string, patterns: string[]): boolean {
  for (const p of patterns) {
    if (p === name || p === relPath) return true;
    const re = cachedGlobToRegExp(p);
    if (re.test(name) || re.test(relPath)) return true;
  }
  return false;
}
