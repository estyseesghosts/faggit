/** Remote parsing, redaction, web URL mapping. */
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Repo } from '../context';
import { runGit } from './exec';
import { targetOf } from './repo';

/** Parsed remote URL. */
export interface ParsedRemote { host: string; path: string; full: string; }

/** A remote config entry. */
export interface RemoteInfo {
  name: string;
  fetchUrl: string;
  pushUrl: string;
  redactedFetch: string;
  redactedPush: string;
  parsed: ParsedRemote | null;
  webType: string | null;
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
export function webTypeForHost(host: string, hostMap: Record<string, string>): string | null {
  if (hostMap[host]) return hostMap[host];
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
export function webBaseFor(remote: ParsedRemote, type: string): string {
  if (type === 'azure') {
    const parts = remote.path.split('/');
    // path org/project/repo -> https://dev.azure.com/org/project/_git/repo
    if (parts.length >= 3) return `https://dev.azure.com/${parts[0]}/${parts[1]}/_git/${parts.slice(2).join('/')}`;
    return `https://dev.azure.com/${remote.path}`;
  }
  if (type === 'sourcehut') return `https://${remote.host}/${remote.path}`;
  return `https://${remote.host}/${remote.path}`;
}

interface WebTemplates { file: (sha: string, p: string, a?: number, b?: number) => string; commit: (sha: string) => string; tree: (ref: string) => string; compare: ((a: string, b: string) => string) | null; }

function templatesFor(type: string, base: string): WebTemplates {
  const enc = (s: string): string => s.split('/').map(encodeURIComponent).join('/');
  switch (type) {
    case 'gitlab':
      return {
        file: (sha, p, a, b) => `${base}/-/blob/${enc(sha)}/${enc(p)}${a !== undefined ? `#L${a}${b !== undefined && b !== a ? `-${b}` : ''}` : ''}`,
        commit: (sha) => `${base}/-/commit/${sha}`,
        tree: (ref) => `${base}/-/tree/${enc(ref)}`,
        compare: (a, b) => `${base}/-/compare/${enc(a)}...${enc(b)}`,
      };
    case 'bitbucket':
      return {
        file: (sha, p, a, b) => `${base}/src/${sha}/${enc(p)}${a !== undefined ? `#lines-${a}:${b ?? a}` : ''}`,
        commit: (sha) => `${base}/commits/${sha}`,
        tree: (ref) => `${base}/src/${enc(ref)}`,
        compare: null,
      };
    case 'gitea':
      return {
        file: (sha, p, a, b) => `${base}/src/commit/${sha}/${enc(p)}${a !== undefined ? `#L${a}${b !== undefined && b !== a ? `-L${b}` : ''}` : ''}`,
        commit: (sha) => `${base}/commit/${sha}`,
        tree: (ref) => `${base}/src/branch/${enc(ref)}`,
        compare: (a, b) => `${base}/compare/${enc(a)}...${enc(b)}`,
      };
    case 'sourcehut':
      return {
        file: (sha, p, a) => `${base}/tree/${sha}/item/${enc(p)}${a !== undefined ? `#L${a}` : ''}`,
        commit: (sha) => `${base}/commit/${sha}`,
        tree: (ref) => `${base}/tree/${enc(ref)}`,
        compare: null,
      };
    case 'azure':
      return {
        file: (sha, p, a) => `${base}?path=${encodeURIComponent('/' + p)}&version=GC${sha}${a !== undefined ? `&line=${a}` : ''}`,
        commit: (sha) => `${base}/commit/${sha}`,
        tree: (ref) => `${base}?version=GB${encodeURIComponent(ref)}`,
        compare: null,
      };
    default: // github
      return {
        file: (sha, p, a, b) => `${base}/blob/${sha}/${enc(p)}${a !== undefined ? `#L${a}${b !== undefined && b !== a ? `-L${b}` : ''}` : ''}`,
        commit: (sha) => `${base}/commit/${sha}`,
        tree: (ref) => `${base}/tree/${enc(ref)}`,
        compare: (a, b) => `${base}/compare/${enc(a)}...${enc(b)}`,
      };
  }
}

/** Builds file/commit/compare web URLs when mappable. */
export function webUrls(remoteType: string | null, base: string | null, kind: 'file' | 'commit' | 'tree' | 'compare', args: { sha?: string; path?: string; ref?: string; a?: string; b?: string; la?: number; lb?: number }): string | null {
  if (!remoteType || !base) return null;
  const t = templatesFor(remoteType, base);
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
    let webType: string | null = null;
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
