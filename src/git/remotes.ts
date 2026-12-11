/** Remote parsing, redaction, web URL mapping. */
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Repo } from '../context';
import { runGit } from './exec';
import { targetOf } from './repo';

/** Parsed remote URL. */
export interface ParsedRemote { host: string; path: string; full: string; }

/** Web host kinds with known URL templates. */
export type WebType = 'github' | 'gitlab' | 'gitea' | 'bitbucket' | 'sourcehut' | 'azure';

const WEB_TYPE_SET: ReadonlySet<string> = new Set(['github', 'gitlab', 'gitea', 'bitbucket', 'sourcehut', 'azure']);

/** Runtime guard for config-supplied host type strings. */
export function isWebType(value: string): value is WebType {
  return WEB_TYPE_SET.has(value);
}

/** A remote config entry. */
export interface RemoteInfo {
  name: string;
  fetchUrl: string;
  pushUrl: string;
  redactedFetch: string;
  redactedPush: string;
  parsed: ParsedRemote | null;
  webType: WebType | null;
  webBase: string | null;
  lastFetch: number | null;
}

/** Redacts userinfo in a URL. */
export function redactUrl(url: string): string {
  return url.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/i, '$1***@');
}

/** Redacts credentials anywhere in text. */
export function redactText(text: string): string {
  return text
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi, '$1***@')
    .replace(/(Authorization:\s*Basic\s+)\S+/gi, '$1***')
    .replace(/((?:token|password|secret|auth|credential)[^\n=]*=\s*)\S+/gi, '$1***');
}

/** Parses ssh/scp/https/git/azure remote URLs. */
export function parseRemoteUrl(urlRaw: string): ParsedRemote | null {
  const url = urlRaw.trim();
  if (!url) return null;
  // Azure SSH: git@ssh.dev.azure.com:v3/org/project/repo
  const azureSsh = /^git@ssh\.dev\.azure\.com:v3\/(.+)$/.exec(url);
  if (azureSsh) return { host: 'ssh.dev.azure.com', path: azureSsh[1].replace(/\.git$/, ''), full: url };
  // scp-style user@host:path
  const scp = /^([^@/:\s]+)@([^/:\s]+):(.+)$/.exec(url);
  if (scp && !url.includes('://')) {
    return { host: scp[2].toLowerCase(), path: scp[3].replace(/\.git$/, '').replace(/^\/+/, ''), full: url };
  }
  // URL-style
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    let path = u.pathname.replace(/^\//, '').replace(/\.git$/, '');
    if (host === 'dev.azure.com') {
      // /org/project/_git/repo
      path = path.replace('/_git/', '/');
    }
    return { host, path, full: url };
  } catch {
    return null;
  }
}

/** Determines web host type from hostname + config map. */
export function webTypeForHost(host: string, hostMap: Record<string, string>): WebType | null {
  const mapped = hostMap[host];
  if (mapped) return isWebType(mapped) ? mapped : null;
  if (host === 'github.com' || host.endsWith('.github.com')) return 'github';
  if (host === 'github.enterprise.com') return 'github';
  if (host === 'gitlab.com' || host.startsWith('gitlab.')) return 'gitlab';
  if (host === 'bitbucket.org') return 'bitbucket';
  if (host === 'codeberg.org' || host.startsWith('gitea.') || host.startsWith('forgejo.')) return 'gitea';
  if (host === 'git.sr.ht' || host.endsWith('.sr.ht')) return 'sourcehut';
  if (host === 'dev.azure.com' || host === 'ssh.dev.azure.com') return 'azure';
  return null;
}

/** Web base URL for a parsed remote. */
export function webBaseFor(remote: ParsedRemote, type: WebType): string {
  if (type === 'azure') {
    const parts = remote.path.split('/');
    // path org/project/repo -> https://dev.azure.com/org/project/_git/repo
    if (parts.length >= 3) return `https://dev.azure.com/${parts[0]}/${parts[1]}/_git/${parts.slice(2).join('/')}`;
    return `https://dev.azure.com/${remote.path}`;
  }
  return `https://${remote.host}/${remote.path}`;
}

interface WebTemplates { file: (sha: string, p: string, a?: number, b?: number) => string; commit: (sha: string) => string; tree: (ref: string) => string; compare: ((a: string, b: string) => string) | null; }

/** Per-host fragments for path-style web URLs; see PATH_HOST_FRAGMENTS. */
interface HostFragments {
  filePrefix: string;
  fileShaSuffix: string;
  encodeFileSha: boolean;
  commitPrefix: string;
  treePrefix: string;
  comparePrefix: string | null;
  lineFragment: (a?: number, b?: number) => string;
}

/** Encodes a path segment-wise, preserving `/` separators. */
function encodePath(s: string): string {
  return s.split('/').map(encodeURIComponent).join('/');
}

/** Line fragment `#L<a>` plus `-<b>` range (`-L` for github/gitea, `-` for gitlab). */
function hashLinesFragment(secondPrefix: string): (a?: number, b?: number) => string {
  return (a, b) => (a === undefined ? '' : `#L${a}${b !== undefined && b !== a ? `${secondPrefix}${b}` : ''}`);
}

const PATH_HOST_FRAGMENTS: Record<Exclude<WebType, 'azure'>, HostFragments> = {
  github: { filePrefix: '/blob/', fileShaSuffix: '/', encodeFileSha: false, commitPrefix: '/commit/', treePrefix: '/tree/', comparePrefix: '/compare/', lineFragment: hashLinesFragment('-L') },
  gitlab: { filePrefix: '/-/blob/', fileShaSuffix: '/', encodeFileSha: true, commitPrefix: '/-/commit/', treePrefix: '/-/tree/', comparePrefix: '/-/compare/', lineFragment: hashLinesFragment('-') },
  gitea: { filePrefix: '/src/commit/', fileShaSuffix: '/', encodeFileSha: false, commitPrefix: '/commit/', treePrefix: '/src/branch/', comparePrefix: '/compare/', lineFragment: hashLinesFragment('-L') },
  bitbucket: { filePrefix: '/src/', fileShaSuffix: '/', encodeFileSha: false, commitPrefix: '/commits/', treePrefix: '/src/', comparePrefix: null, lineFragment: (a, b) => (a === undefined ? '' : `#lines-${a}:${b ?? a}`) },
  sourcehut: { filePrefix: '/tree/', fileShaSuffix: '/item/', encodeFileSha: false, commitPrefix: '/commit/', treePrefix: '/tree/', comparePrefix: null, lineFragment: (a) => (a === undefined ? '' : `#L${a}`) },
};

/** Shared path-style web URL builder parameterized by per-host fragments. */
function buildPathTemplates(base: string, frags: HostFragments): WebTemplates {
  const comparePrefix = frags.comparePrefix;
  return {
    file: (sha, p, a, b) => `${base}${frags.filePrefix}${frags.encodeFileSha ? encodePath(sha) : sha}${frags.fileShaSuffix}${encodePath(p)}${frags.lineFragment(a, b)}`,
    commit: (sha) => `${base}${frags.commitPrefix}${sha}`,
    tree: (ref) => `${base}${frags.treePrefix}${encodePath(ref)}`,
    compare: comparePrefix === null ? null : (a, b) => `${base}${comparePrefix}${encodePath(a)}...${encodePath(b)}`,
  };
}

function templatesFor(type: WebType, base: string): WebTemplates | null {
  if (type === 'azure') {
    return {
      file: (sha, p, a) => `${base}?path=${encodeURIComponent('/' + p)}&version=GC${sha}${a !== undefined ? `&line=${a}` : ''}`,
      commit: (sha) => `${base}/commit/${sha}`,
      tree: (ref) => `${base}?version=GB${encodeURIComponent(ref)}`,
      compare: null,
    };
  }
  const frags: HostFragments | undefined = PATH_HOST_FRAGMENTS[type];
  if (!frags) return null;
  return buildPathTemplates(base, frags);
}

/** Builds file/commit/compare web URLs when mappable. */
export function webUrls(remoteType: WebType | null, base: string | null, kind: 'file' | 'commit' | 'tree' | 'compare', args: { sha?: string; path?: string; ref?: string; a?: string; b?: string; la?: number; lb?: number }): string | null {
  // Runtime guard: untyped callers/config may pass unknown types; never fabricate a host template.
  if (!remoteType || !base || !isWebType(remoteType)) return null;
  const t = templatesFor(remoteType, base);
  if (!t) return null;
  if (kind === 'commit' && args.sha) return t.commit(args.sha);
  if (kind === 'file' && args.sha && args.path !== undefined) return t.file(args.sha, args.path, args.la, args.lb);
  if (kind === 'tree' && args.ref) return t.tree(args.ref);
  if (kind === 'compare' && args.a && args.b && t.compare) return t.compare(args.a, args.b);
  return null;
}

/** All remotes for a repo (redacted for display). */
export async function getRemotes(repo: Repo, hostMap: Record<string, string>): Promise<RemoteInfo[]> {
  const r = await runGit(targetOf(repo), ['config', '--get-regexp', '^remote\\..*\\.(url|pushurl|fetch)$']);
  const byName = new Map<string, { fetch: string; push: string }>();
  if (r.ok) {
    for (const line of r.text.split('\n')) {
      const m = /^remote\.([^.\s]+)\.(url|pushurl|fetch)\s+(.*)$/.exec(line.trim());
      if (!m) continue;
      const name = m[1]; const key = m[2]; const val = m[3];
      const cur = byName.get(name) ?? { fetch: '', push: '' };
      if (key === 'url') cur.fetch = val;
      if (key === 'pushurl') cur.push = val;
      byName.set(name, cur);
    }
  }
  let lastFetch: number | null = null;
  try { lastFetch = (await stat(join(repo.gitDir, 'FETCH_HEAD'))).mtimeMs; } catch { lastFetch = null; }
  const out: RemoteInfo[] = [];
  for (const [name, v] of byName.entries()) {
    const effective = v.fetch || v.push;
    const parsed = parseRemoteUrl(effective);
    let webType: WebType | null = null;
    let webBase: string | null = null;
    if (parsed) {
      webType = webTypeForHost(parsed.host, hostMap);
      if (webType) webBase = webBaseFor(parsed, webType);
    }
    out.push({
      name, fetchUrl: v.fetch, pushUrl: v.push,
      redactedFetch: redactUrl(v.fetch), redactedPush: v.push ? redactUrl(v.push) : '',
      parsed, webType, webBase, lastFetch,
    });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

/** Config value (single get) — returns undefined if absent. */
export async function configGet(repo: Repo, key: string): Promise<string | undefined> {
  const r = await runGit(targetOf(repo), ['config', '--get', key]);
  return r.ok ? r.text.trim() : undefined;
}

/** All config (list form), redacted lines. */
export async function configListRedacted(repo: Repo): Promise<string> {
  const r = await runGit(targetOf(repo), ['config', '--list']);
  if (!r.ok) return '';
  const lines = r.text.split('\n').map((line) => {
    if (/(token|password|secret|auth|credential)/i.test(line) || /extraheader/i.test(line)) {
      const eq = line.indexOf('=');
      return eq >= 0 ? `${line.slice(0, eq + 1)}***` : line;
    }
    return redactText(line);
  });
  return lines.join('\n');
}
