/** Configuration loading and CLI parsing. */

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
  const home = process.env.HOME ?? '/root';
  return {
    root: `${home}/workdir`,
    port: 7777,
    depth: 6,
    ignore: [...DEFAULT_IGNORE],
    rescanInterval: 60,
    me: [],
    editorUrl: '',
    hostMap: {},
    archived: [],
    cacheDir: `${home}/.cache/gitshelf`,
    noDiskCache: false,
    configFile: `${home}/.config/gitshelf/config.json`,
    open: false,
    maxBlobBytes: 2 * 1024 * 1024,
    maxDiffBytes: 512 * 1024,
    gitTimeoutMs: 10000,
    maxGitConcurrency: 8,
  };
}

type JsonRecord = Record<string, unknown>;

/** Applies known JSON keys onto config. */
function applyJson(cfg: Config, data: JsonRecord): void {
  const str = (k: string): string | undefined => (typeof data[k] === 'string' ? (data[k] as string) : undefined);
  const num = (k: string): number | undefined => (typeof data[k] === 'number' ? (data[k] as number) : undefined);
  const arr = (k: string): string[] | undefined =>
    Array.isArray(data[k]) ? (data[k] as unknown[]).filter((x): x is string => typeof x === 'string') : undefined;
  if (str('root')) cfg.root = str('root') as string;
  if (num('port') !== undefined) cfg.port = num('port') as number;
  if (num('depth') !== undefined) cfg.depth = num('depth') as number;
  if (arr('ignore')) cfg.ignore = arr('ignore') as string[];
  if (num('rescanInterval') !== undefined) cfg.rescanInterval = num('rescanInterval') as number;
  if (num('rescan-interval') !== undefined) cfg.rescanInterval = num('rescan-interval') as number;
  if (arr('me')) cfg.me = arr('me') as string[];
  if (str('editorUrl')) cfg.editorUrl = str('editorUrl') as string;
  if (str('editor-url')) cfg.editorUrl = str('editor-url') as string;
  if (arr('archived')) cfg.archived = arr('archived') as string[];
  if (str('cacheDir')) cfg.cacheDir = str('cacheDir') as string;
  if (str('cache-dir')) cfg.cacheDir = str('cache-dir') as string;
  if (data['noDiskCache'] === true || data['no-disk-cache'] === true) cfg.noDiskCache = true;
  if (data['open'] === true) cfg.open = true;
  if (data['hostMap'] && typeof data['hostMap'] === 'object') {
    cfg.hostMap = { ...(data['hostMap'] as JsonRecord) } as Record<string, string>;
  }
  if (data['hosts'] && typeof data['hosts'] === 'object') {
    Object.assign(cfg.hostMap, data['hosts'] as JsonRecord);
  }
}

/** Parses CLI args into a Config merged over file config and defaults. */
export async function loadConfig(argv: string[]): Promise<Config> {
  const cfg = defaultConfig();
  // Find explicit --config first.
  let configFile = cfg.configFile;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config' && argv[i + 1]) configFile = argv[i + 1];
  }
  cfg.configFile = configFile;
  try {
    const text = await Bun.file(configFile).text();
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === 'object') applyJson(cfg, parsed as JsonRecord);
  } catch {
    // No config file: fine.
  }
  const next = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined) throw new Error(`Missing value for ${flag}`);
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
      case '--config': i++; break;
      case '--no-disk-cache': cfg.noDiskCache = true; break;
      case '--open': cfg.open = true; break;
      case '--host-map': {
        const v = next(i, a); i++;
        const eq = v.indexOf('=');
        if (eq > 0) cfg.hostMap[v.slice(0, eq)] = v.slice(eq + 1);
        break;
      }
      case '--help': case '-h': break;
      default:
        if (a.startsWith('--')) throw new Error(`Unknown flag: ${a}`);
        break;
    }
  }
  if (!Number.isInteger(cfg.port) || cfg.port < 0 || cfg.port > 65535) throw new Error(`Invalid --port: ${cfg.port}`);
  if (!Number.isInteger(cfg.depth) || cfg.depth < 0) throw new Error(`Invalid --depth: ${cfg.depth}`);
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

/** Tests a path/name against ignore globs and exact dir names. */
export function matchesIgnore(name: string, relPath: string, patterns: string[]): boolean {
  for (const p of patterns) {
    if (p === name || p === relPath) return true;
    if (globToRegExp(p).test(name) || globToRegExp(p).test(relPath)) return true;
  }
  return false;
}
