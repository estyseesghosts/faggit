/** Filesystem discovery, classification and grouping. */
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import type { AppState, JjInfo, Repo, RepoKind } from '../context';
import { matchesIgnore } from '../config';
import { runGit } from './exec';
import { pathExists } from './repo';

interface Candidate {
  dir: string;
  kind: RepoKind;
  worktreePath: string | null;
  gitDir: string;
  commonDir: string;
  isBare: boolean;
  jj?: JjInfo;
}

async function readTextSafe(p: string): Promise<string> {
  try { return await readFile(p, 'utf8'); } catch { return ''; }
}

async function isDirectoryPath(p: string): Promise<boolean> {
  try { return (await stat(p)).isDirectory(); } catch { return false; }
}

/** Looks bare by structure. */
async function looksBare(dir: string): Promise<boolean> {
  return (await pathExists(join(dir, 'HEAD'))) && (await isDirectoryPath(join(dir, 'objects'))) && (await isDirectoryPath(join(dir, 'refs')));
}

/** Resolves gitdir/commonDir via rev-parse (fallback: filesystem). */
async function resolveDirs(dir: string, bare: boolean): Promise<{ gitDir: string; commonDir: string }> {
  // A `.git` file (linked worktree/submodule) names its real gitdir; parse
  // it first, then let rev-parse refine both dirs below.
  const dotGit = join(dir, '.git');
  let gitDir = dotGit;
  let commonDir = dotGit;
  try {
    const st = await stat(dotGit);
    if (st.isFile()) {
      const content = await readTextSafe(dotGit);
      const m = /gitdir:\s*(.+)/.exec(content);
      if (m) {
        const gd = m[1].trim();
        gitDir = gd.startsWith('/') ? gd : resolve(dir, gd);
        const commonFile = join(gitDir, 'commondir');
        const commonText = (await readTextSafe(commonFile)).trim();
        commonDir = commonText ? (commonText.startsWith('/') ? commonText : resolve(gitDir, commonText)) : gitDir;
      }
    }
  } catch { /* fall through */ }
  const r = await runGit({ gitDir, workTree: bare ? null : dir }, ['rev-parse', '--absolute-git-dir', '--git-common-dir', '--is-bare-repository']);
  if (r.ok) {
    const lines = r.text.trim().split('\n');
    if (lines[0]) gitDir = lines[0].trim();
    if (lines[1]) {
      const cd = lines[1].trim();
      commonDir = cd.startsWith('/') ? cd : resolve(bare ? gitDir : dir, cd);
    }
  }
  if (bare) { gitDir = dir; commonDir = dir; }
  return { gitDir, commonDir };
}

/** Parses .gitmodules paths for a worktree dir (from disk). */
async function gitmodulesPaths(dir: string): Promise<Set<string>> {
  const out = new Set<string>();
  const text = await readTextSafe(join(dir, '.gitmodules'));
  for (const m of text.matchAll(/path\s*=\s*(.+)/g)) out.add(m[1].trim());
  return out;
}

/**
 * Resolves a `.jj` directory into a jj repo candidate, or null when the jj
 * store is missing/not git-backed (callers then fall back to `.git`).
 * `.jj/repo` is a directory for the main workspace and a file naming the
 * main workspace's repo dir (relative to `.jj`) for secondary workspaces.
 */
async function classifyJjChild(dir: string, dotJj: string): Promise<Candidate | null> {
  try {
    const repoPath = join(dotJj, 'repo');
    let repoDir = '';
    try {
      const st = await stat(repoPath);
      if (st.isDirectory()) {
        repoDir = repoPath;
      } else if (st.isFile()) {
        const content = (await readTextSafe(repoPath)).trim();
        if (!content) return null;
        repoDir = resolve(dotJj, content);
      } else {
        return null;
      }
    } catch { return null; }
    const storeDir = join(repoDir, 'store');
    const type = (await readTextSafe(join(storeDir, 'type'))).trim();
    if (type !== 'git') return null;
    const gitTarget = (await readTextSafe(join(storeDir, 'git_target'))).trim();
    let storeGitDir = '';
    if (gitTarget) {
      storeGitDir = resolve(storeDir, gitTarget);
    } else {
      const fallback = join(storeDir, 'git');
      if (!(await pathExists(fallback))) return null;
      storeGitDir = fallback;
    }
    const dotGitPath = resolve(dir, '.git');
    let colocated = storeGitDir === dotGitPath;
    if (!colocated) {
      try { colocated = (await realpath(storeGitDir)) === (await realpath(dotGitPath)); } catch { colocated = false; }
    }
    let gitDir = storeGitDir;
    let commonDir = storeGitDir;
    if (await pathExists(dotGitPath)) {
      // Colocated main (`.git` dir) or secondary workspace (`.git` file):
      // reuse the usual resolution against that git dir.
      const dirs = await resolveDirs(dir, false);
      gitDir = dirs.gitDir;
      commonDir = dirs.commonDir;
    } else {
      // Non-colocated: the backing git dir is the store git dir itself;
      // resolve its common dir from a `commondir` file when present.
      const commonText = (await readTextSafe(join(storeGitDir, 'commondir'))).trim();
      commonDir = commonText ? resolve(storeGitDir, commonText) : storeGitDir;
    }
    const jj: JjInfo = { root: dir, repoDir, storeGitDir, colocated };
    return { dir, kind: 'normal', worktreePath: dir, gitDir, commonDir, isBare: false, jj };
  } catch { return null; }
}

/** Classifies one directory as a repo candidate, or null when it is not one. */
async function classifyChild(childReal: string): Promise<Candidate | null> {
  const dotJj = join(childReal, '.jj');
  if (await pathExists(dotJj)) {
    const jjCandidate = await classifyJjChild(childReal, dotJj);
    if (jjCandidate) return jjCandidate;
    // Not a git-backed jj repo: fall through to the `.git` checks below.
  }
  const dotGit = join(childReal, '.git');
  if (await pathExists(dotGit)) {
    try {
      const st = await stat(dotGit);
      if (st.isDirectory()) {
        const dirs = await resolveDirs(childReal, false);
        return { dir: childReal, kind: 'normal', worktreePath: childReal, gitDir: dirs.gitDir, commonDir: dirs.commonDir, isBare: false };
      }
      if (st.isFile()) {
        const content = await readTextSafe(dotGit);
        const dirs = await resolveDirs(childReal, false);
        let kind: RepoKind = 'worktree';
        if (dirs.gitDir.includes(`${sep}.git${sep}modules${sep}`)) kind = 'submodule';
        else if (content.includes('modules/')) kind = 'submodule';
        return { dir: childReal, kind, worktreePath: childReal, gitDir: dirs.gitDir, commonDir: dirs.commonDir, isBare: false };
      }
    } catch { /* fall through to the bare check */ }
  }
  if (await looksBare(childReal)) {
    const r = await runGit({ gitDir: childReal, workTree: null }, ['rev-parse', '--is-bare-repository']);
    if (r.ok && r.text.trim() === 'true') {
      const dirs = await resolveDirs(childReal, true);
      return { dir: childReal, kind: 'bare', worktreePath: null, gitDir: dirs.gitDir, commonDir: dirs.commonDir, isBare: true };
    }
  }
  return null;
}

/** BFS over root: classify each child dir, enqueue subdirs up to depthMax. */
async function collectCandidates(state: AppState): Promise<Candidate[]> {
  const root = state.config.root;
  const depthMax = state.config.depth;
  const visited = new Set<string>();
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  const candidates: Candidate[] = [];
  let rootReal = root;
  try { rootReal = await realpath(root); } catch { /* keep */ }
  visited.add(rootReal);
  while (queue.length > 0) {
    const item = queue.shift();
    if (!item) break;
    const { dir, depth } = item;
    let entries: Array<{ name: string; isDirectory: boolean; isSymbolicLink: boolean }> = [];
    try {
      const raw = await readdir(dir, { withFileTypes: true });
      entries = raw.map((e) => ({ name: e.name, isDirectory: e.isDirectory(), isSymbolicLink: e.isSymbolicLink() }));
    } catch { continue; }
    // The current dir itself is classified by its parent's enumeration;
    // root itself is handled after the loop.
    for (const ent of entries) {
      if (ent.name === '.git' || ent.name === '.jj') continue;
      const child = join(dir, ent.name);
      const rel = relative(root, child);
      if (matchesIgnore(ent.name, rel.split(sep).join('/'), state.config.ignore)) continue;
      let childReal = child;
      let isDirEnt = ent.isDirectory;
      if (ent.isSymbolicLink) {
        try { childReal = await realpath(child); } catch { continue; }
        if (!(childReal === rootReal || childReal.startsWith(rootReal + sep))) continue;
        if (visited.has(childReal)) continue;
        try { isDirEnt = (await stat(childReal)).isDirectory(); } catch { continue; }
      } else {
        try { childReal = await realpath(child); } catch { /* keep */ }
      }
      if (!isDirEnt) continue;
      const candidate = await classifyChild(childReal);
      if (candidate) candidates.push(candidate);
      if (depth + 1 >= depthMax) continue;
      if (visited.has(childReal)) continue;
      visited.add(childReal);
      queue.push({ dir: childReal, depth: depth + 1 });
    }
  }
  // Root itself being a repo / bare root (not already found via children).
  const rootDot = join(rootReal, '.git');
  const rootDotJj = join(rootReal, '.jj');
  const foundRoot = candidates.some((c) => c.worktreePath === rootReal || c.gitDir === rootReal);
  if (!foundRoot) {
    const rootJj = (await pathExists(rootDotJj)) ? await classifyJjChild(rootReal, rootDotJj) : null;
    if (rootJj) {
      candidates.push(rootJj);
    } else if (await pathExists(rootDot)) {
      const dirs = await resolveDirs(rootReal, false);
      candidates.push({ dir: rootReal, kind: 'normal', worktreePath: rootReal, gitDir: dirs.gitDir, commonDir: dirs.commonDir, isBare: false });
    } else if (await looksBare(rootReal)) {
      candidates.push({ dir: rootReal, kind: 'bare', worktreePath: null, gitDir: rootReal, commonDir: rootReal, isBare: true });
    }
  }
  return candidates;
}

/** Builds Repo records (ids/names) from candidates. */
function candidatesToRepos(root: string, candidates: Candidate[]): { repos: Repo[]; byWorktree: Map<string, Repo> } {
  const repos: Repo[] = [];
  const byWorktree = new Map<string, Repo>();
  for (const c of candidates) {
    const basePath = c.worktreePath ?? c.gitDir;
    let id = relative(root, basePath).split(sep).join('/');
    if (id === '..' || id.startsWith('../')) continue;
    if (id === '') id = '.';
    const name = id === '.' ? basePath.split(sep).pop() ?? basePath : id.split('/').pop() ?? id;
    const repo: Repo = {
      id, name, kind: c.kind, worktreePath: c.worktreePath, gitDir: c.gitDir,
      commonDir: c.commonDir, isBare: c.isBare, parentId: null, relation: null,
      children: [], hasDashSegment: id.split('/').includes('-'),
    };
    if (c.jj) repo.jj = c.jj;
    repos.push(repo);
    if (c.worktreePath) byWorktree.set(c.worktreePath, repo);
  }
  return { repos, byWorktree };
}

/**
 * Reclassifies submodules (via enclosing repos' .gitmodules, memoized per
 * worktree) and linked worktrees (same commonDir as the main repo).
 * Returns repos grouped by commonDir for the grouping pass.
 */
async function linkRepoRelations(repos: Repo[]): Promise<Map<string, Repo[]>> {
  const gitmodulesCache = new Map<string, Promise<Set<string>>>();
  const modsFor = (worktreePath: string): Promise<Set<string>> => {
    let hit = gitmodulesCache.get(worktreePath);
    if (!hit) {
      hit = gitmodulesPaths(worktreePath);
      gitmodulesCache.set(worktreePath, hit);
    }
    return hit;
  };
  for (const repo of repos) {
    if (!repo.worktreePath || repo.kind === 'submodule') continue;
    // jj repos keep kind 'normal'; secondary workspaces are grouped by
    // repoDir in applyGrouping, not reclassified as git submodules.
    if (repo.jj) continue;
    // Find enclosing repo whose .gitmodules lists this relative path.
    for (const other of repos) {
      if (other === repo || !other.worktreePath) continue;
      if (!repo.worktreePath.startsWith(other.worktreePath + sep)) continue;
      const relToParent = relative(other.worktreePath, repo.worktreePath).split(sep).join('/');
      const mods = await modsFor(other.worktreePath);
      if (mods.has(relToParent)) { repo.kind = 'submodule'; break; }
    }
  }
  const byCommon = new Map<string, Repo[]>();
  for (const r of repos) {
    const list = byCommon.get(r.commonDir) ?? [];
    list.push(r); byCommon.set(r.commonDir, list);
  }
  for (const list of byCommon.values()) {
    if (list.length < 2) continue;
    const main = list.find((r) => r.gitDir === r.commonDir && !r.isBare) ?? list.find((r) => !r.isBare);
    if (!main) continue;
    for (const r of list) {
      if (r === main || r.kind === 'submodule') continue;
      // jj secondary workspaces keep kind 'normal' (relation 'workspace').
      if (r.jj) continue;
      if (r.gitDir !== r.commonDir) r.kind = 'worktree';
    }
  }
  return byCommon;
}

/** True for the main jj workspace (its own `.jj/repo` is the repo dir). */
function isJjMainWorkspace(repo: Repo): boolean {
  return Boolean(repo.jj && join(repo.jj.root, '.jj', 'repo') === repo.jj.repoDir);
}

/**
 * Grouping: parent = jj main workspace (for secondary workspaces), or
 * nearest enclosing repo, or submodule superproject, or worktree main.
 */
function applyGrouping(repos: Repo[], byCommon: Map<string, Repo[]>): void {
  const mainByCommon = new Map<string, Repo>();
  for (const list of byCommon.values()) {
    const main = list.find(isJjMainWorkspace) ?? list.find((r) => r.gitDir === r.commonDir && !r.isBare);
    if (main) mainByCommon.set(list[0].commonDir, main);
  }
  // jj workspaces sharing a repoDir belong together under the main one.
  const jjGroups = new Map<string, Repo[]>();
  for (const repo of repos) {
    if (!repo.jj) continue;
    const list = jjGroups.get(repo.jj.repoDir) ?? [];
    list.push(repo);
    jjGroups.set(repo.jj.repoDir, list);
  }
  const jjParentById = new Map<string, Repo>();
  for (const list of jjGroups.values()) {
    if (list.length < 2) continue;
    const main = list.find(isJjMainWorkspace) ?? list[0];
    if (!main) continue;
    for (const repo of list) {
      if (repo !== main) jjParentById.set(repo.id, main);
    }
  }
  for (const repo of repos) {
    let parent: Repo | null = null;
    let relation: Repo['relation'] = null;
    const jjParent = repo.jj ? jjParentById.get(repo.id) : undefined;
    if (jjParent && jjParent !== repo) {
      parent = jjParent;
      relation = 'workspace';
    } else if (repo.kind === 'worktree') {
      const main = mainByCommon.get(repo.commonDir);
      if (main && main !== repo) { parent = main; relation = 'worktree'; }
    }
    if (!parent && repo.worktreePath) {
      let bestLen = -1;
      for (const other of repos) {
        if (other === repo || !other.worktreePath) continue;
        if (other.worktreePath === repo.worktreePath) continue;
        if (!repo.worktreePath.startsWith(other.worktreePath + sep)) continue;
        if (other.worktreePath.length > bestLen) { bestLen = other.worktreePath.length; parent = other; }
      }
      if (parent) relation = repo.kind === 'submodule' ? 'submodule' : 'nested';
    }
    if (parent) {
      repo.parentId = parent.id;
      repo.relation = relation;
      parent.children.push(repo.id);
    }
  }
}

/** Discovers all repos under root. */
export async function discover(state: AppState): Promise<void> {
  const candidates = await collectCandidates(state);
  const { repos, byWorktree } = candidatesToRepos(state.config.root, candidates);
  const byCommon = await linkRepoRelations(repos);
  applyGrouping(repos, byCommon);
  repos.sort((a, b) => a.id.localeCompare(b.id));
  for (const r of repos) r.children.sort();
  state.repos = repos;
  state.byId = new Map(repos.map((r) => [r.id, r]));
  state.byWorktree = byWorktree;
  state.lastScan = new Date();
  state.scanCount++;
}
