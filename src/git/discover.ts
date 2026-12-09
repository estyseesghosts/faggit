/** Filesystem discovery, classification and grouping. */
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import type { AppState, Repo, RepoKind } from '../context';
import { matchesIgnore } from '../config';
import { runGit } from './exec';

interface Candidate {
  dir: string;
  kind: RepoKind;
  worktreePath: string | null;
  gitDir: string;
  commonDir: string;
  isBare: boolean;
}

async function readTextSafe(p: string): Promise<string> {
  try { return await readFile(p, 'utf8'); } catch { return ''; }
}

async function exists(p: string): Promise<boolean> {
  try { await stat(p); return true; } catch { return false; }
}

async function isDir(p: string): Promise<boolean> {
  try { return (await stat(p)).isDirectory(); } catch { return false; }
}

/** Looks bare by structure. */
async function looksBare(dir: string): Promise<boolean> {
  return (await exists(join(dir, 'HEAD'))) && (await isDir(join(dir, 'objects'))) && (await isDir(join(dir, 'refs')));
}

/** Resolves gitdir/commonDir via rev-parse (fallback: filesystem). */
async function resolveDirs(dir: string, bare: boolean): Promise<{ gitDir: string; commonDir: string }> {
  const target = bare ? { gitDir: dir, workTree: null } : { gitDir: join(dir, '.git'), workTree: dir };
  // For .git file case, git-dir resolution needs --git-dir=<file>? Use rev-parse with gitDir as .git path; git handles file? Better run with cwd semantics via --git-dir pointing to worktree .git file is not valid. Use gitDir=dir/.git when directory, else parse file.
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
    void target;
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

/** Discovers all repos under root. */
export async function discover(state: AppState): Promise<void> {
  const root = state.config.root;
  const depthMax = state.config.depth;
  const visited = new Set<string>();
  const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }];
  const candidates: Candidate[] = [];
  let rootReal = root;
  try { rootReal = await realpath(root); } catch { /* keep */ }
  visited.add(rootReal);
  while (queue.length > 0) {
    const item = queue.shift() as { dir: string; depth: number };
    const { dir, depth } = item;
    let entries: Array<{ name: string; isDirectory: boolean; isSymbolicLink: boolean }> = [];
    try {
      const raw = await readdir(dir, { withFileTypes: true });
      entries = raw.map((e) => ({ name: e.name, isDirectory: e.isDirectory(), isSymbolicLink: e.isSymbolicLink() }));
    } catch { continue; }
    // Classify current dir itself handled by parent enumeration; root may be a repo? handle: check dir for repos except root handled below by enqueue logic.
    for (const ent of entries) {
      if (ent.name === '.git') continue;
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
      // Repo classification at child.
      const dotGit = join(childReal, '.git');
      let classified = false;
      if (await exists(dotGit)) {
        try {
          const st = await stat(dotGit);
          if (st.isDirectory()) {
            const dirs = await resolveDirs(childReal, false);
            candidates.push({ dir: childReal, kind: 'normal', worktreePath: childReal, gitDir: dirs.gitDir, commonDir: dirs.commonDir, isBare: false });
            classified = true;
          } else if (st.isFile()) {
            const content = await readTextSafe(dotGit);
            const dirs = await resolveDirs(childReal, false);
            let kind: RepoKind = 'worktree';
            if (dirs.gitDir.includes(`${sep}.git${sep}modules${sep}`)) kind = 'submodule';
            else if (content.includes('modules/')) kind = 'submodule';
            candidates.push({ dir: childReal, kind, worktreePath: childReal, gitDir: dirs.gitDir, commonDir: dirs.commonDir, isBare: false });
            classified = true;
          }
        } catch { /* ignore */ }
      }
      if (!classified && (await looksBare(childReal))) {
        const r = await runGit({ gitDir: childReal, workTree: null }, ['rev-parse', '--is-bare-repository']);
        if (r.ok && r.text.trim() === 'true') {
          const dirs = await resolveDirs(childReal, true);
          candidates.push({ dir: childReal, kind: 'bare', worktreePath: null, gitDir: dirs.gitDir, commonDir: dirs.commonDir, isBare: true });
          classified = true;
        }
      }
      void classified;
      if (depth + 1 >= depthMax) continue;
      if (visited.has(childReal)) continue;
      visited.add(childReal);
      queue.push({ dir: childReal, depth: depth + 1 });
    }
  }
  // Also: root itself being a repo / bare root.
  // (BFS above enumerates children; add root if it is a repo and not already found.)
  const rootDot = join(rootReal, '.git');
  const foundRoot = candidates.some((c) => c.worktreePath === rootReal || c.gitDir === rootReal);
  if (!foundRoot) {
    if (await exists(rootDot)) {
      const dirs = await resolveDirs(rootReal, false);
      candidates.push({ dir: rootReal, kind: 'normal', worktreePath: rootReal, gitDir: dirs.gitDir, commonDir: dirs.commonDir, isBare: false });
    } else if (await looksBare(rootReal)) {
      candidates.push({ dir: rootReal, kind: 'bare', worktreePath: null, gitDir: rootReal, commonDir: rootReal, isBare: true });
    }
  }
  // Build Repo records.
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
    repos.push(repo);
    if (c.worktreePath) byWorktree.set(c.worktreePath, repo);
  }
  // Submodule reclassification via parent .gitmodules.
  for (const repo of repos) {
    if (!repo.worktreePath || repo.kind === 'submodule') continue;
    // find enclosing repo whose .gitmodules lists this relative path
    for (const other of repos) {
      if (other === repo || !other.worktreePath) continue;
      if (!repo.worktreePath.startsWith(other.worktreePath + sep)) continue;
      const relToParent = relative(other.worktreePath, repo.worktreePath).split(sep).join('/');
      const mods = await gitmodulesPaths(other.worktreePath);
      if (mods.has(relToParent)) { repo.kind = 'submodule'; break; }
    }
  }
  // Linked worktrees: same commonDir as main repo.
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
      if (r.gitDir !== r.commonDir) { r.kind = 'worktree'; }
    }
  }
  // Grouping: parent = nearest enclosing repo, or submodule superproject, or worktree main.
  const mainByCommon = new Map<string, Repo>();
  for (const list of byCommon.values()) {
    const main = list.find((r) => r.gitDir === r.commonDir && !r.isBare);
    if (main) mainByCommon.set(list[0].commonDir, main);
  }
  for (const repo of repos) {
    let parent: Repo | null = null;
    let relation: Repo['relation'] = null;
    if (repo.kind === 'worktree') {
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
  repos.sort((a, b) => a.id.localeCompare(b.id));
  for (const r of repos) r.children.sort();
  state.repos = repos;
  state.byId = new Map(repos.map((r) => [r.id, r]));
  state.byWorktree = byWorktree;
  state.lastScan = new Date();
  state.scanCount++;
}
