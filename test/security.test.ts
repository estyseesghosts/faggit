/** Direct security unit/integration tests: git arg allowlist, HTTP gate, ref resolution. */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { rm } from 'node:fs/promises';
import { assertSafeRev, validateGitArgs, runGit, ReadOnlyViolation } from '../src/git/exec';
import { checkRequest } from '../src/http/security';
import { resolveRefPath } from '../src/http/router';
import { escapeRepoId, targetOf } from '../src/git/repo';
import { makeTempRepo, type TempRepo } from './repo-fixture';

/**
 * Builds a minimal Request-shaped object. Bun's Request constructor does
 * not synthesise a Host header from the URL, while real Bun.serve requests
 * always carry one, so tests set Host explicitly (or omit it) here.
 */
function fakeRequest(
  method: string, url: string, headers: Record<string, string> = {},
): Request {
  const shaped = { method, url, headers: new Headers(headers) };
  return shaped as unknown as Request;
}

/** Runs checkRequest and returns 'ok' or the rejection status. */
function check(
  method: string, path: string, headers: Record<string, string>, port?: number,
): number | 'ok' {
  const req = fakeRequest(method, `http://placeholder${path}`, headers);
  const result = checkRequest(req, port);
  return result.ok ? 'ok' : result.response.status;
}

const GOOD_HOST = { host: '127.0.0.1:7777' };

describe('validateGitArgs accept table', () => {
  const accepted: Array<[string, string[]]> = [
    ['log', ['log', '--oneline', '-5', 'main']],
    ['log format', ['log', '--format=%H%x1e', '--end-of-options', 'main']],
    ['show commit', ['show', '--stat', 'HEAD']],
    ['cat-file oid', ['cat-file', '-p', 'a'.repeat(40)]],
    ['status porcelain', ['status', '--porcelain=v2', '-z', '--untracked-files=all']],
    ['grep attached pattern', ['grep', '-z', '-e-needle', '--', 'main']],
    ['pathspec after -- may start with dash', ['diff', '--', '-dashfile.txt']],
    ['worktree list', ['worktree', 'list', '--porcelain', '-z']],
    ['config get', ['config', '--get', 'remote.origin.url']],
    ['config list', ['config', '--list']],
    ['format-patch stdout', ['format-patch', '--stdout', '-1', 'abc123']],
    ['hash-object read-only', ['hash-object', '--', 'file.txt']],
    ['archive to stdout', ['archive', '--format=tar', 'HEAD']],
    ['ls-tree', ['ls-tree', '-z', 'main', 'src/']],
    ['rev-parse', ['rev-parse', '--verify', 'HEAD^{commit}']],
    ['blame', ['blame', '--porcelain', 'main', '--', 'f.txt']],
  ];
  for (const [label, args] of accepted) {
    test(`accepts ${label}`, () => {
      expect(() => validateGitArgs(args)).not.toThrow();
    });
  }
});

describe('validateGitArgs reject table', () => {
  const rejected: Array<[string, string[], RegExp]> = [
    ['empty command', [], /Empty/],
    ['unknown subcommand push', ['push', 'origin', 'main'], /Forbidden git subcommand/],
    ['commit subcommand', ['commit', '-m', 'x'], /Forbidden git subcommand/],
    ['open-files-in-pager with =', ['log', '--open-files-in-pager=evil-cmd', 'main'], /--open-files-in-pager/],
    ['open-files-in-pager bare', ['log', '--open-files-in-pager', 'less', 'main'], /--open-files-in-pager/],
    ['upload-pack with =', ['log', '--upload-pack=evil', 'main'], /--upload-pack/],
    ['upload-pack bare', ['diff', '--upload-pack', 'evil'], /--upload-pack/],
    ['exec with =', ['log', '--exec=evil', 'main'], /--exec/],
    ['exec bare', ['show', '--exec', 'evil'], /--exec/],
    ['-O attached', ['log', '-Oevil', 'main'], /-O/],
    ['-O bare', ['show', '-O', 'out.txt'], /-O/],
    ['output with =', ['diff', '--output=/tmp/pwned', 'main'], /--output/],
    ['output bare', ['log', '--output', '/tmp/pwned', 'main'], /--output/],
    ['config injection with =', ['log', '--config=alias.x=!evil', 'main'], /--config/],
    ['config injection bare', ['status', '--config', 'x'], /--config/],
    ['newline in arg', ['log', 'main\n--exec=evil'], /control character/],
    ['carriage return in arg', ['log', 'ma\rin'], /control character/],
    ['NUL in arg', ['log', 'ma\u0000in'], /control character/],
    ['worktree add', ['worktree', 'add', '/tmp/x'], /Forbidden git worktree/],
    ['config set form', ['config', 'user.name', 'Evil'], /Forbidden git config form/],
    ['config --file', ['config', '--get', '--file=/etc/passwd', 'x'], /Forbidden git config flag/],
    ['format-patch without stdout', ['format-patch', '-1', 'abc'], /requires --stdout/],
    ['format-patch -o', ['format-patch', '--stdout', '-o', '/tmp/out'], /output directory forbidden/],
    ['format-patch --output-dir', ['format-patch', '--stdout', '--output=/tmp/out'], /output directory forbidden/],
    ['hash-object -w', ['hash-object', '-w', 'file.txt'], /hash-object -w forbidden/],
    ['hash-object --stdin-paths', ['hash-object', '--stdin-paths'], /hash-object -w forbidden/],
    ['archive -o', ['archive', '-o', 'out.tgz', 'HEAD'], /archive output/],
    ['archive --remote', ['archive', '--remote=evil.example', 'HEAD'], /archive output/],
  ];
  for (const [label, args, pattern] of rejected) {
    test(`rejects ${label}`, () => {
      expect(() => validateGitArgs(args)).toThrow(ReadOnlyViolation);
      expect(() => validateGitArgs(args)).toThrow(pattern);
    });
  }
});

describe('assertSafeRev', () => {
  const accepted = [
    'main', 'feature/a/b', 'HEAD', 'HEAD~1', 'HEAD^2', 'v1.0', 'release-1.2',
    '@', 'main@{1}', 'a'.repeat(40), 'origin/main', 'tags/v1', 'main:src/f.ts',
  ];
  for (const rev of accepted) {
    test(`accepts ${rev}`, () => {
      expect(assertSafeRev(rev)).toBe(rev);
    });
  }
  const rejected: Array<[string, string]> = [
    ['empty', ''], ['leading dash short', '-x'], ['leading dash long', '--upload-pack=evil'],
    ['exec flag', '--exec=evil'], ['-O flag', '-Oout'], ['newline', 'a\nb'],
    ['carriage return', 'a\rb'], ['NUL', 'a\u0000b'], ['control char', 'a\u001fb'],
    ['DEL char', 'a\u007fb'], ['tab', 'a\tb'],
  ];
  for (const [label, rev] of rejected) {
    test(`rejects ${label}`, () => {
      expect(() => assertSafeRev(rev)).toThrow(ReadOnlyViolation);
      expect(() => assertSafeRev(rev)).toThrow(/Unsafe revision/);
    });
  }
});

describe('checkRequest', () => {
  test('allowed host with configured port', () => {
    expect(check('GET', '/', GOOD_HOST, 7777)).toBe('ok');
    expect(check('GET', '/alpha/-/tree/main/', GOOD_HOST, 7777)).toBe('ok');
  });
  test('localhost allowed', () => {
    expect(check('GET', '/', { host: 'localhost:7777' }, 7777)).toBe('ok');
    expect(check('GET', '/', { host: 'LOCALHOST:7777' }, 7777)).toBe('ok');
  });
  test('wrong port rejected when port configured', () => {
    expect(check('GET', '/', { host: '127.0.0.1:9999' }, 7777)).toBe(421);
    expect(check('GET', '/', { host: 'localhost:9999' }, 7777)).toBe(421);
    expect(check('GET', '/', { host: '127.0.0.1' }, 7777)).toBe(421);
  });
  test('any loopback port allowed when no port configured (port 0)', () => {
    expect(check('GET', '/', { host: '127.0.0.1:54321' }, 0)).toBe('ok');
    expect(check('GET', '/', { host: '127.0.0.1' }, 0)).toBe('ok');
    expect(check('GET', '/', { host: '127.0.0.1:54321' })).toBe('ok');
    expect(check('GET', '/', GOOD_HOST, undefined)).toBe('ok');
  });
  test('missing Host rejected', () => {
    expect(check('GET', '/', {}, 7777)).toBe(421);
    expect(check('GET', '/', {}, 0)).toBe(421);
  });
  test('foreign Host rejected', () => {
    expect(check('GET', '/', { host: 'evil.example.com:7777' }, 7777)).toBe(421);
    expect(check('GET', '/', { host: '127.0.0.1.evil.example.com:7777' }, 7777)).toBe(421);
    expect(check('GET', '/', { host: '127.0.0.1:7777@evil.example.com' }, 7777)).toBe(421);
  });
  test('HEAD allowed on normal paths', () => {
    expect(check('HEAD', '/', GOOD_HOST, 7777)).toBe('ok');
  });
  test('GET and HEAD on rescan pass the gate; the router handler enforces 405', () => {
    // Layering in src: checkRequest allows read-only GET/HEAD generally,
    // and handleRescan (router.ts) returns 405 for non-POST. The HTTP-level
    // 405 is asserted in routes.test.ts; here we pin the gate behaviour.
    expect(check('GET', '/_/rescan', GOOD_HOST, 7777)).toBe('ok');
    expect(check('HEAD', '/_/rescan', GOOD_HOST, 7777)).toBe('ok');
    expect(check('GET', '/_/rescan?back=/alpha', GOOD_HOST, 7777)).toBe('ok');
  });
  test('POST rescan allowed', () => {
    expect(check('POST', '/_/rescan', GOOD_HOST, 7777)).toBe('ok');
    expect(check('POST', '/_/rescan?back=/alpha', GOOD_HOST, 7777)).toBe('ok');
  });
  test('POST elsewhere and other methods are 405', () => {
    expect(check('POST', '/', GOOD_HOST, 7777)).toBe(405);
    expect(check('POST', '/alpha', GOOD_HOST, 7777)).toBe(405);
    expect(check('PUT', '/_/rescan', GOOD_HOST, 7777)).toBe(405);
    expect(check('DELETE', '/', GOOD_HOST, 7777)).toBe(405);
    expect(check('PATCH', '/_/rescan', GOOD_HOST, 7777)).toBe(405);
  });
  test('method check runs before host check', () => {
    expect(check('POST', '/', { host: 'evil.example.com' }, 7777)).toBe(405);
  });
  test('cross-site Sec-Fetch-Site rejected', () => {
    expect(check('GET', '/', { ...GOOD_HOST, 'sec-fetch-site': 'cross-site' }, 7777)).toBe(403);
    expect(check('GET', '/', { ...GOOD_HOST, 'sec-fetch-site': 'Cross-Site' }, 7777)).toBe(403);
    expect(check('POST', '/_/rescan', { ...GOOD_HOST, 'sec-fetch-site': 'cross-site' }, 7777)).toBe(403);
  });
  test('same-origin and same-site Sec-Fetch-Site allowed', () => {
    expect(check('GET', '/', { ...GOOD_HOST, 'sec-fetch-site': 'same-origin' }, 7777)).toBe('ok');
    expect(check('GET', '/', { ...GOOD_HOST, 'sec-fetch-site': 'same-site' }, 7777)).toBe('ok');
    expect(check('GET', '/', { ...GOOD_HOST, 'sec-fetch-site': 'none' }, 7777)).toBe('ok');
  });
  test('rejections carry nosniff header', () => {
    const req = fakeRequest('GET', 'http://placeholder/', { host: 'evil.example.com' });
    const result = checkRequest(req, 7777);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.response.headers.get('x-content-type-options')).toBe('nosniff');
    }
  });
});

describe('runGit result flags', () => {
  let tmp: TempRepo;
  let bigTmp: TempRepo;
  beforeAll(async () => {
    tmp = await makeTempRepo('gitshelf-exec-');
    await tmp.write('f.txt', 'one\n');
    tmp.commitAll('one');
    await tmp.write('f.txt', 'one\ntwo\n');
    tmp.commitAll('two');
    // Large history so a 0 ms timeout reliably fires before git exits
    // (a two-commit log completes in under a millisecond).
    bigTmp = await makeTempRepo('gitshelf-exec-big-');
    let data = '';
    for (let i = 0; i < 2000; i++) {
      const msg = `commit ${i}`;
      data += 'commit refs/heads/main\n';
      data += `mark :${i + 1}\n`;
      data += `committer Ada Dev <ada@example.com> ${1700000000 + i * 10} +0000\n`;
      data += `data ${msg.length}\n${msg}\n`;
      if (i > 0) data += `from :${i}\n`;
      const line = `${i}\n`;
      data += `M 100644 inline f.txt\ndata ${line.length}\n${line}\n`;
    }
    const proc = Bun.spawn(['git', 'fast-import', '--quiet'], {
      cwd: bigTmp.dir, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
    });
    proc.stdin.write(new TextEncoder().encode(data));
    proc.stdin.end();
    const code = await proc.exited;
    if (code !== 0) {
      throw new Error(`fast-import failed: ${await new Response(proc.stderr).text()}`);
    }
    if (bigTmp.revParse('HEAD^{commit}') === '') throw new Error('fast-import produced no HEAD');
  });
  afterAll(async () => {
    await rm(tmp.dir, { recursive: true, force: true });
    await rm(bigTmp.dir, { recursive: true, force: true });
  });

  test('normal run reports ok with truncated/timedOut false', async () => {
    const r = await runGit(targetOf(tmp.repo), ['log', '--format=%H', 'main']);
    expect(r.ok).toBe(true);
    expect(r.truncated).toBe(false);
    expect(r.timedOut).toBe(false);
    expect(r.text).toContain(tmp.revParse('HEAD'));
  });

  test('output beyond byte cap reports truncated and not ok', async () => {
    const r = await runGit(
      targetOf(tmp.repo), ['log', '--format=%H', 'main'], { maxBytes: 8 },
    );
    expect(r.truncated).toBe(true);
    expect(r.ok).toBe(false);
    expect(r.stdout.length).toBeLessThanOrEqual(8);
  });

  test('tiny timeout reports timedOut and not ok', async () => {
    const r = await runGit(
      targetOf(bigTmp.repo), ['log', '--format=%H', 'main'], { timeoutMs: 0 },
    );
    expect(r.timedOut).toBe(true);
    expect(r.ok).toBe(false);
  });
});

describe('resolveRefPath', () => {
  let tmp: TempRepo;
  let firstSha = '';
  let secondSha = '';

  beforeAll(async () => {
    tmp = await makeTempRepo('gitshelf-resolve-');
    await tmp.write('src/f.ts', 'first\n');
    await tmp.write('d.txt', 'dashrepo\n');
    tmp.commitAll('first');
    firstSha = tmp.revParse('HEAD');
    tmp.git(['tag', 'v1']);
    tmp.git(['tag', '-a', 'v1.0', '-m', 'Release 1.0']);
    await tmp.write('src/f.ts', 'second\n');
    tmp.commitAll('second');
    secondSha = tmp.revParse('HEAD');
    // Branch v1 moves to the second commit; the tag stays on the first.
    tmp.git(['branch', '-f', 'v1', secondSha]);
    tmp.git(['branch', 'feature/a/b']);
  });

  afterAll(async () => {
    await rm(tmp.dir, { recursive: true, force: true });
  });

  test('full sha resolves with remaining path', async () => {
    const r = await resolveRefPath(tmp.repo, [secondSha, 'src/f.ts']);
    expect(r?.ref).toBe(secondSha);
    expect(r?.path).toBe('src/f.ts');
    expect(r?.sha).toBe(secondSha);
  });

  test('short sha prefix resolves via commit verify', async () => {
    const short = secondSha.slice(0, 8);
    const r = await resolveRefPath(tmp.repo, [short, 'src/f.ts']);
    expect(r?.ref).toBe(short);
    expect(r?.path).toBe('src/f.ts');
    expect(r?.sha).toBe(secondSha);
  });

  test('tag-vs-branch v1 collision resolves to the tag target', async () => {
    const r = await resolveRefPath(tmp.repo, ['v1', 'src/f.ts']);
    expect(r?.ref).toBe('v1');
    expect(r?.path).toBe('src/f.ts');
    // Git rev-parse checks refs/tags/v1 before refs/heads/v1.
    expect(r?.sha).toBe(firstSha);
    expect(r?.sha).not.toBe(secondSha);
  });

  test('annotated tag resolves to peeled commit', async () => {
    const r = await resolveRefPath(tmp.repo, ['v1.0', 'd.txt']);
    expect(r?.ref).toBe('v1.0');
    expect(r?.sha).toBe(firstSha);
  });

  test('branch with slashes wins longest prefix', async () => {
    const r = await resolveRefPath(tmp.repo, ['feature', 'a', 'b', 'src/f.ts']);
    expect(r?.ref).toBe('feature/a/b');
    expect(r?.path).toBe('src/f.ts');
  });

  test('plain branch prefix resolves with path remainder', async () => {
    // Note: branches 'feature' and 'feature/a/b' cannot coexist as refs
    // (D/F conflict), so longest-prefix between them is covered by the
    // synthetic splitRefPath unit test in unit.test.ts.
    const r = await resolveRefPath(tmp.repo, ['main', 'src/f.ts']);
    expect(r?.ref).toBe('main');
    expect(r?.path).toBe('src/f.ts');
    expect(r?.sha).toBe(secondSha);
  });

  test(':worktree resolves to HEAD sha with remainder as path', async () => {
    const r = await resolveRefPath(tmp.repo, [':worktree', 'src/f.ts']);
    expect(r?.ref).toBe(':worktree');
    expect(r?.path).toBe('src/f.ts');
    expect(r?.sha).toBe(secondSha);
  });

  test('unknown ref returns null', async () => {
    expect(await resolveRefPath(tmp.repo, ['no-such-ref', 'src/f.ts'])).toBeNull();
    expect(await resolveRefPath(tmp.repo, [])).toBeNull();
  });

  test('dash-segment repo id does not affect ref resolution', async () => {
    const dashRepo = { ...tmp.repo, id: '-/dashrepo', hasDashSegment: true };
    const r = await resolveRefPath(dashRepo, ['main', 'd.txt']);
    expect(r?.ref).toBe('main');
    expect(r?.path).toBe('d.txt');
    expect(r?.sha).toBe(secondSha);
    expect(escapeRepoId('-/dashrepo')).toBe('%2D/dashrepo');
    expect(escapeRepoId('alpha')).toBe('alpha');
    expect(escapeRepoId('parent/submod')).toBe('parent/submod');
  });
});
