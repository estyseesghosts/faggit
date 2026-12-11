/** Route smoke, security, partial-clone and read-only crawl tests. */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let fixturesDir = '';
let ROOT = '';
let PORT = 0;
let BASE = '';
let proc: ReturnType<typeof Bun.spawn> | null = null;
const bodies: string[] = [];

/** Fixture symlink target contents; must never be served through the app. */
const OUTSIDE_SECRET = 'OUTSIDE-SECRET-CONTENTS-12345';

/** Fixtures only contain jj repos when jj was installed at build time. */
const HAS_JJ = ((): boolean => {
  try {
    return Bun.spawnSync(['jj', '--version']).exitCode === 0;
  } catch {
    return false;
  }
})();

async function waitForServer(): Promise<void> {
  const spawned = proc;
  if (!spawned || !(spawned.stdout instanceof ReadableStream)) {
    throw new Error('Server process has no stdout stream');
  }
  const outStream: ReadableStream<Uint8Array> = spawned.stdout;
  let stderrText = '';
  void (async () => {
    try {
      if (!(spawned.stderr instanceof ReadableStream)) return;
      const reader = spawned.stderr.getReader();
      const dec = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        stderrText += dec.decode(value);
      }
    } catch { /* process ended */ }
  })();
  const reader = outStream.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value);
    const m = /Serving at http:\/\/127\.0\.0\.1:(\d+)\//.exec(buf);
    if (m) {
      PORT = Number(m[1]);
      BASE = `http://127.0.0.1:${PORT}`;
      return;
    }
  }
  throw new Error(`Server did not start in time. stdout:\n${buf}\nstderr:\n${stderrText}`);
}

async function get(path: string, headers: Record<string, string> = {}): Promise<Response> {
  const res = await fetch(`${BASE}${path}`, { headers: { Host: `127.0.0.1:${PORT}`, ...headers }, redirect: 'manual' });
  if (res.status === 200) {
    try { bodies.push(await res.clone().text()); } catch { /* stream */ }
  }
  return res;
}

function snapshot(): string {
  const result = Bun.spawnSync(['find', ROOT, '-printf', '%p %T@ %s\n'], { stdout: 'pipe', stderr: 'pipe' });
  return new TextDecoder().decode(result.stdout).split('\n').sort().join('\n');
}

beforeAll(async () => {
  fixturesDir = await mkdtemp(join(tmpdir(), 'gitshelf-routes-'));
  ROOT = join(fixturesDir, 'root');
  const build = Bun.spawnSync(['bash', 'test/fixtures/build.sh'], {
    stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, GS_FIXTURES_DIR: fixturesDir },
  });
  if (build.exitCode !== 0) {
    throw new Error(`fixture build failed: ${new TextDecoder().decode(build.stderr)}`);
  }
  // The build must stamp the fixtures with the build.sh checksum so a
  // changed script can never be silently reused with stale fixtures.
  const stampFile = join(fixturesDir, '.build-version');
  if (!existsSync(stampFile)) throw new Error('fixture build did not write .build-version stamp');
  const cksum = Bun.spawnSync(['cksum', 'test/fixtures/build.sh'], { stdout: 'pipe', stderr: 'pipe' });
  const expectedStamp = new TextDecoder().decode(cksum.stdout).trim().split(/\s+/).slice(0, 2).join(' ');
  const actualStamp = readFileSync(stampFile, 'utf8').trim();
  if (actualStamp !== expectedStamp) {
    throw new Error(`fixture stamp mismatch: ${actualStamp} != ${expectedStamp}`);
  }
  proc = Bun.spawn(['bun', 'run', 'src/main.ts', '--root', ROOT, '--port', '0', '--no-disk-cache'], {
    stdout: 'pipe', stderr: 'pipe', cwd: process.cwd(),
  });
  await waitForServer();
}, 300000);

afterAll(async () => {
  if (proc) {
    proc.kill('SIGTERM');
    await proc.exited.catch(() => undefined);
    proc = null;
  }
  if (fixturesDir) await rm(fixturesDir, { recursive: true, force: true });
});

const REPO_IDS = ['alpha', 'alpha-wt', 'empty', 'detached', 'conflict', 'rebasing', 'parent', 'parent/submod', 'alpha/nested-inner', 'alpha/nested-inner/deep/inner2', 'alpha.git', 'shallow', 'partial', 'weird', 'hist10k', 'subsrc', '-/dashrepo'];

/** Per-page URL suffixes exercised for every fixture repo. */
const PAGES: Array<{ key: string; suffix: string }> = [
  { key: 'root', suffix: '' },
  { key: 'tree', suffix: '/-/tree/main/' },
  { key: 'commits', suffix: '/-/commits/main' },
  { key: 'branches', suffix: '/-/branches' },
  { key: 'tags', suffix: '/-/tags' },
  { key: 'status', suffix: '/-/status' },
  { key: 'stashes', suffix: '/-/stashes' },
  { key: 'worktrees', suffix: '/-/worktrees' },
  { key: 'nested', suffix: '/-/nested' },
  { key: 'reflog', suffix: '/-/reflog' },
  { key: 'about', suffix: '/-/about' },
  { key: 'insights', suffix: '/-/insights' },
  { key: 'search', suffix: '/-/search?q=alpha' },
];

/**
 * Expected-status table: every page is 200 unless overridden here.
 * The empty repo has no commits, so its default-branch tree (what the
 * repo-root redirect targets) and an explicit tree/main are 404; its
 * list pages (branches, tags, status, ...) still render at 200.
 */
const EXPECTED_OVERRIDES: Record<string, Partial<Record<string, number>>> = {
  empty: { root: 404, tree: 404 },
};

function expectedStatus(repoId: string, pageKey: string): number {
  return EXPECTED_OVERRIDES[repoId]?.[pageKey] ?? 200;
}

describe('route smoke', () => {
  test('home lists repositories and root path', async () => {
    const res = await get('/');
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('repositories');
    expect(text).toContain('alpha');
  }, 120000);

  test('every repo page returns its expected status with PathBar', async () => {
    for (const id of REPO_IDS) {
      const enc = id.split('/').map(encodeURIComponent).join('/');
      for (const page of PAGES) {
        const expected = expectedStatus(id, page.key);
        const res = await get(`/${enc}${page.suffix}`);
        let final = res;
        if (page.key === 'root') {
          // Repo root redirects (302) to the default-branch tree.
          expect(res.status).toBe(302);
          const loc = res.headers.get('location') ?? '/';
          final = await get(loc);
        }
        expect(final.status, `${id} ${page.key}`).toBe(expected);
        if (final.status === 200) {
          const text = await final.text();
          expect(text, `${id} ${page.key} pathbar`).toContain('pathbar');
        }
      }
    }
  }, 300000);

  test('alpha blob, blame, raw, commit, compare, worktree', async () => {
    const checks: Array<[string, string]> = [
      ['/alpha/-/blob/main/README.md', 'Alpha'],
      ['/alpha/-/blame/main/README.md', 'Alpha'],
      ['/alpha/-/tree/%3Aworktree/', 'Working'],
      ['/alpha/-/blob/%3Aworktree/src/core.ts', '42'],
      ['/alpha/-/compare/main...feature/a/b', 'ahead'],
      ['/alpha/-/search?q=answer&ref=main', 'matches in'],
      ['/alpha/-/insights/languages', 'TypeScript'],
      ['/alpha/-/insights/contributors', 'Ada'],
      ['/_/search?q=alpha', 'alpha'],
      ['/_/activity', 'activity'],
    ];
    for (const [path, needle] of checks) {
      const res = await get(path);
      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text.toLowerCase()).toContain(needle.toLowerCase());
    }
    const raw = await get('/alpha/-/raw/main/src/core.ts');
    expect(raw.status).toBe(200);
  }, 120000);

  test('home activity fragment is global (no repo parameter needed)', async () => {
    const count = await get('/_/frag/homeactivity?part=count');
    expect(count.status).toBe(200);
    expect((await count.text()).trim()).toMatch(/^\d+$/);
    const section = await get('/_/frag/homeactivity');
    expect(section.status).toBe(200);
    const text = await section.text();
    expect(text === '' || text.includes('heatmapwrap')).toBe(true);
  }, 120000);

  test(':worktree commits route redirects to status', async () => {
    const res = await get('/alpha/-/commits/%3Aworktree');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/alpha/-/status');
    const followed = await get(res.headers.get('location') ?? '/');
    expect(followed.status).toBe(200);
    expect(await followed.text()).toContain('pathbar');
  }, 60000);

  test('commit sha page + patch/diff + archive', async () => {
    const commits = await get('/alpha/-/commits/main');
    const text = await commits.text();
    const m = /commit\/([0-9a-f]{40})/.exec(text);
    expect(m).not.toBeNull();
    const sha = m![1];
    const page = await get(`/alpha/-/commit/${sha}`);
    expect(page.status).toBe(200);
    const patch = await get(`/alpha/-/commit/${sha}.patch`);
    expect(patch.status).toBe(200);
    const diff = await get(`/alpha/-/commit/${sha}.diff`);
    expect(diff.status).toBe(200);
    const arch = await get(`/alpha/-/archive/main.tar.gz`);
    expect(arch.status).toBe(200);
  }, 120000);

  test('worktree containment via HTTP', async () => {
    // Final-segment escaping symlink: the raw route must 404 and must
    // never serve the target file's contents.
    const rawEscape = await get('/alpha/-/raw/%3Aworktree/escape-link');
    const rawBody = await rawEscape.text();
    expect(rawEscape.status).toBe(404);
    expect(rawBody).not.toContain(OUTSIDE_SECRET);
    // The blob view may describe the symlink itself, but must not leak
    // the target's contents either.
    const blobEscape = await get('/alpha/-/blob/%3Aworktree/escape-link');
    const blobBody = await blobEscape.text();
    expect(blobEscape.status).toBe(200);
    expect(blobBody).not.toContain(OUTSIDE_SECRET);
    const gitDir = await get('/alpha/-/blob/%3Aworktree/.git/config');
    expect(gitDir.status).toBeGreaterThanOrEqual(400);
    const traversal = await get('/alpha/-/tree/%3Aworktree/..%2F..%2Fetc');
    expect(traversal.status).toBeGreaterThanOrEqual(400);
  }, 60000);

  test('partial clone missing blob message, no fetch side effects', async () => {
    const res = await get('/partial/-/blob/main/src/core.ts');
    const text = await res.text();
    expect(text.toLowerCase()).toMatch(/not available locally|missing|not found/);
  }, 60000);
});

describe('security', () => {
  test('bad Host -> 421', async () => {
    const res = await fetch(`${BASE}/`, { headers: { Host: 'evil.example.com' } });
    expect(res.status).toBe(421);
  });
  test('POST -> 405', async () => {
    const res = await fetch(`${BASE}/`, { method: 'POST', headers: { Host: `127.0.0.1:${PORT}` } });
    expect(res.status).toBe(405);
  });
  test('cross-site Sec-Fetch-Site -> 403', async () => {
    const res = await fetch(`${BASE}/`, { headers: { Host: `127.0.0.1:${PORT}`, 'Sec-Fetch-Site': 'cross-site' } });
    expect(res.status).toBe(403);
  });
  test('GET and HEAD /_/rescan -> 405, POST allowed', async () => {
    for (const method of ['GET', 'HEAD']) {
      const res = await fetch(`${BASE}/_/rescan`, { method, headers: { Host: `127.0.0.1:${PORT}` }, redirect: 'manual' });
      expect(res.status, method).toBe(405);
    }
    const post = await fetch(`${BASE}/_/rescan`, { method: 'POST', headers: { Host: `127.0.0.1:${PORT}` }, redirect: 'manual' });
    expect(post.status).toBe(302);
    expect(post.headers.get('location')).toBe('/');
  });
  test('open-redirect back targets fall back to home', async () => {
    const cases: Array<[string, string]> = [
      ['//evil.example.com', '/'],
      ['https://evil.example.com', '/'],
      ['/\\evil.example.com', '/'],
      ['javascript:alert(1)', '/'],
      ['/alpha', '/alpha'],
      ['/alpha/-/tree/main/', '/alpha/-/tree/main/'],
    ];
    for (const [back, expectedLocation] of cases) {
      const res = await fetch(`${BASE}/_/rescan?back=${encodeURIComponent(back)}`, {
        method: 'POST', redirect: 'manual', headers: { Host: `127.0.0.1:${PORT}` },
      });
      expect(res.status, back).toBe(302);
      expect(res.headers.get('location'), back).toBe(expectedLocation);
    }
  });
  test('raw html served as text/plain with sandbox CSP', async () => {
    const res = await get('/alpha/-/raw/main/page.html');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type') ?? '').toContain('text/plain');
    expect(res.headers.get('content-security-policy') ?? '').toContain('sandbox');
    expect(res.headers.get('content-security-policy') ?? '').toContain("default-src 'none'");
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    const body = await res.text();
    expect(body).toContain('Fixture HTML page');
    // Served as inert text, never as a live HTML document.
    expect(body).toContain('<script>alert(1)</script>');
  });
  test('html pages carry nosniff and locked-down CSP', async () => {
    const htmlRes = await get('/alpha/-/tree/main/');
    expect(htmlRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(htmlRes.headers.get('content-security-policy') ?? '').toContain("default-src 'none'");
  });
  // Route-level warm-cache forgery needs a second server whose cache keys
  // embed a fingerprint only the server can compute cheaply; the forgery
  // resistance itself (key format, byte recomputation, shape validation)
  // is covered directly in unit.test.ts "warm cache forgery resistance".
  test.skip('warm-cache forgery at HTTP level (covered in unit.test.ts)', () => undefined);
  test('no fixture token in any body', () => {
    for (const b of bodies) expect(b).not.toContain('SECRETTOKEN123');
  });
});

describe('static guarantees', () => {
  test('Bun.spawn only in exec modules; fs writes only in cache.ts', () => {
    const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
      const p = join(dir, name);
      return statSync(p).isDirectory() ? walk(p) : [p];
    });
    const files = walk('src').filter((f) => f.endsWith('.ts'));
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      // The two vetted spawn wrappers: git (src/git/exec.ts) and jj
      // (src/jj/exec.ts, the read-only allowlist). Nothing else may spawn.
      if (f !== 'src/git/exec.ts' && f !== 'src/jj/exec.ts') expect(text).not.toContain('Bun.spawn');
      if (f !== 'src/cache.ts') {
        for (const tok of ['Bun.write', 'writeFile(', 'mkdir(', 'utimes', 'chmod(']) {
          expect(text).not.toContain(tok);
        }
      }
    }
  });
});

describe.skipIf(!HAS_JJ)('jj repos', () => {
  test('bookmarks page lists main under the Bookmark heading', async () => {
    const res = await get('/jjrepo/-/bookmarks');
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('Bookmarks');
    expect(text).toContain('Bookmark');
    expect(text).toContain('main');
    expect(text).toContain('left');
    expect(text).toContain('right');
  }, 120000);

  test('operations page lists at least one operation', async () => {
    const res = await get('/jjrepo/-/operations');
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('Operations');
    expect(text).not.toContain('No operations.');
    const m = /(\d+) operations?/.exec(text);
    expect(m).not.toBeNull();
    expect(Number(m![1])).toBeGreaterThan(0);
  }, 120000);

  test('workspaces page lists ws2', async () => {
    const res = await get('/jjrepo/-/workspaces');
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('Workspaces');
    expect(text).toContain('ws2');
  }, 120000);

  test('status page shows the working-copy view', async () => {
    const res = await get('/jjrepo/-/status');
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('Working copy');
    expect(text).toContain('(@ vs @-)');
    expect(text).toContain('@');
  }, 120000);

  test('non-colocated jj repo is browsable', async () => {
    const res = await get('/jjnonco');
    expect(res.status).toBe(302);
    const loc = res.headers.get('location') ?? '/';
    const followed = await get(loc);
    expect(followed.status).toBe(200);
    const text = await followed.text();
    expect(text).toContain('pathbar');
    // The tree page renders even though the git store lives outside
    // the workspace (no `.git` in jjnonco).
    const tree = await get('/jjnonco/-/tree/%3Aworktree/');
    expect(tree.status).toBe(200);
    const treeText = await tree.text();
    expect(treeText).toContain('pathbar');
    expect(treeText).toContain('n.txt');
  }, 120000);
});

describe('read-only crawl', () => {
  test('crawl changes nothing on disk', async () => {
    const before = snapshot();
    const seeds: string[] = ['/', '/_/search?q=alpha', '/_/activity'];
    for (const id of REPO_IDS) {
      const enc = id.split('/').map(encodeURIComponent).join('/');
      seeds.push(`/${enc}/-/tree/main/`, `/${enc}/-/commits/main`, `/${enc}/-/branches`, `/${enc}/-/tags`, `/${enc}/-/status`, `/${enc}/-/about`, `/${enc}/-/insights`, `/${enc}/-/tree/%3Aworktree/`);
    }
    seeds.push('/alpha/-/blob/main/README.md', '/alpha/-/blame/main/README.md', '/alpha/-/raw/main/README.md', '/alpha/-/raw/main/page.html', '/alpha/-/compare/main...feature/a/b', '/alpha/-/archive/main.tar.gz', '/alpha/-/search?q=answer&ref=main', '/alpha/-/commits/%3Aworktree');
    // The snapshot above hashes the whole fixture tree (including the jj
    // repos' `.jj` directories); seeding the jj pages proves browsing
    // them never snapshots or otherwise writes to those directories.
    if (HAS_JJ) {
      seeds.push('/jjrepo/-/bookmarks', '/jjrepo/-/operations', '/jjrepo/-/workspaces', '/jjrepo/-/status', '/jjrepo/-/tree/%3Aworktree/', '/jjnonco/-/tree/%3Aworktree/', '/jjnonco/-/status');
    }
    const visited = new Set<string>();
    const queue: Array<{ url: string; depth: number }> = seeds.map((url) => ({ url, depth: 0 }));
    let count = 0;
    while (queue.length && count < 400) {
      const { url, depth } = queue.shift()!;
      if (visited.has(url)) continue;
      visited.add(url);
      count++;
      let res: Response;
      try { res = await get(url); } catch { continue; }
      if ((res.status >= 300 && res.status < 400) && depth < 2) {
        const loc = res.headers.get('location');
        if (loc && queue.length < 500) queue.push({ url: loc.startsWith('http') ? new URL(loc).pathname + new URL(loc).search : loc, depth: depth + 1 });
        continue;
      }
      if (res.status !== 200) continue;
      const ct = res.headers.get('content-type') ?? '';
      if (!ct.includes('text/html')) continue;
      const text = await res.text();
      if (depth >= 2) continue;
      const hrefs = [...text.matchAll(/href="([^"]+)"/g)].map((m) => m[1]);
      for (const h of hrefs) {
        if (h.startsWith('http://') || h.startsWith('https://')) {
          try { const u = new URL(h); if (u.host !== `127.0.0.1:${PORT}`) continue; queue.push({ url: u.pathname + u.search, depth: depth + 1 }); } catch { continue; }
        } else if (h.startsWith('/')) {
          queue.push({ url: h.split('#')[0], depth: depth + 1 });
        }
      }
    }
    expect(count).toBeGreaterThan(20);
    const after = snapshot();
    expect(after).toBe(before);
    for (const b of bodies) expect(b).not.toContain('SECRETTOKEN123');
  }, 600000);
});
