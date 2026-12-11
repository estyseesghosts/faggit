/** Shared temp-repo helpers for integration tests (hermetic, per-test dirs). */
import { mkdtemp, writeFile, mkdir, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Repo } from '../src/context';

/** A throwaway git repository plus convenience helpers. */
export interface TempRepo {
  dir: string;
  repo: Repo;
  git: (args: string[]) => string;
  write: (relPath: string, content: string | Uint8Array) => Promise<void>;
  commitAll: (message: string) => void;
  revParse: (rev: string) => string;
}

/** Runs git in dir, returns trimmed stdout, throws on failure. */
export function gitIn(dir: string, args: string[]): string {
  const r = Bun.spawnSync(['git', ...args], {
    cwd: dir, stdout: 'pipe', stderr: 'pipe',
    env: {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Ada Dev', GIT_AUTHOR_EMAIL: 'ada@example.com',
      GIT_COMMITTER_NAME: 'Ada Dev', GIT_COMMITTER_EMAIL: 'ada@example.com',
    },
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

/** Creates a fresh temp repo on branch main with helpers bound to it. */
export async function makeTempRepo(prefix = 'gitshelf-test-'): Promise<TempRepo> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  const git = (args: string[]): string => gitIn(dir, args);
  git(['init', '-q', '-b', 'main']);
  const write = async (relPath: string, content: string | Uint8Array): Promise<void> => {
    const abs = join(dir, relPath);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content);
  };
  const commitAll = (message: string): void => {
    git(['add', '-A']);
    git(['-c', 'user.email=ada@example.com', '-c', 'user.name=Ada Dev', 'commit', '-q', '-m', message]);
  };
  const revParse = (rev: string): string => git(['rev-parse', rev]);
  const repo: Repo = {
    id: 'fixture', name: 'fixture', kind: 'normal', worktreePath: dir,
    gitDir: join(dir, '.git'), commonDir: join(dir, '.git'),
    isBare: false, parentId: null, relation: null, children: [], hasDashSegment: false,
  };
  return { dir, repo, git, write, commitAll, revParse };
}

/** Marks a file executable (fixtures for exec-bit language counting). */
export async function makeExecutable(absPath: string): Promise<void> {
  await chmod(absPath, 0o755);
}
