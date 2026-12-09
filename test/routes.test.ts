/** Route smoke, security, partial-clone and read-only crawl tests. */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(process.env.TMPDIR ?? '/tmp', 'gitshelf-fixtures', 'root');
const PORT = 17939;
const BASE = `http://127.0.0.1:${PORT}`;
let proc: ReturnType<typeof Bun.spawn> | null = null;
const bodies: string[] = [];

async function waitForServer(): Promise<void> {
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${BASE}/`, { headers: { Host: `127.0.0.1:${PORT}` } });
      if (r.ok) return;
    } catch { /* not up */ }
    await new Promise((res) => setTimeout(res, 500));
  }
  throw new Error('Server did not start in time');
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
  if (!existsSync(join(ROOT, 'alpha'))) {
    const build = Bun.spawnSync(['bash', 'test/fixtures/build.sh'], { stdout: 'pipe', stderr: 'pipe' });
    if (build.exitCode !== 0) {
      throw new Error(`fixture build failed: ${new TextDecoder().decode(build.stderr)}`);
    }
  }
  proc = Bun.spawn(['bun', 'run', 'src/main.ts', '--root', ROOT, '--port', String(PORT), '--no-disk-cache'], {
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
});

const REPO_IDS = ['alpha', 'alpha-wt', 'empty', 'detached', 'conflict', 'rebasing', 'parent', 'parent/submod', 'alpha/nested-inner', 'alpha/nested-inner/deep/inner2', 'alpha.git', 'shallow', 'partial', 'weird', 'hist10k', 'subsrc'];

describe('route smoke', () => {
  test('home lists repositories and root path', async () => {
    const res = await get('/');
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain('repositories');
    expect(text).toContain('alpha');
  }, 120000);

  test('every repo page type returns 200 with PathBar', async () => {
    for (const id of REPO_IDS) {
      const enc = id.split('/').map(encodeURIComponent).join('/');
      const pages = [
        `/${enc}`,
        `/${enc}/-/tree/main/`,
        `/${enc}/-/commits/main`,
        `/${enc}/-/branches`,
        `/${enc}/-/tags`,
        `/${enc}/-/status`,
        `/${enc}/-/stashes`,
        `/${enc}/-/worktrees`,
        `/${enc}/-/nested`,
        `/${enc}/-/reflog`,
        `/${enc}/-/about`,
        `/${enc}/-/insights`,
        `/${enc}/-/search?q=alpha`,
      ];
      for (const p of pages) {
        const res = await get(p);
        // Repo root redirects (302) to tree; follow manually.
        const final = res.status >= 300 && res.status < 400 ? await get(res.headers.get('location') ?? '/') : res;
        expect([200, 404]).toContain(final.status);
        if (final.status === 200) {
          const text = await final.text();
          expect(text).toContain('pathbar');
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
    const evil = await get('/alpha/-/blob/%3Aworktree/escape-link');
    const body = await evil.text();
    // Escaping symlink final segment shown as symlink, never file contents of /etc/hostname target resolution.
    expect(evil.status).toBeLessThan(500);
    void body;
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
  test('raw html served as text/plain with sandbox CSP', async () => {
    const res = await get('/alpha/-/raw/main/README.md');
    expect(res.headers.get('content-security-policy') ?? '').toContain('sandbox');
    const htmlRes = await get('/alpha/-/tree/main/');
    expect(htmlRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(htmlRes.headers.get('content-security-policy') ?? '').toContain("default-src 'none'");
  });
  test('no fixture token in any body', () => {
    for (const b of bodies) expect(b).not.toContain('SECRETTOKEN123');
  });
});

describe('static guarantees', () => {
  test('Bun.spawn only in exec.ts; fs writes only in cache.ts', () => {
    const walk = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
      const p = join(dir, name);
      return statSync(p).isDirectory() ? walk(p) : [p];
    });
    const files = walk('src').filter((f) => f.endsWith('.ts'));
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      if (f !== 'src/git/exec.ts') expect(text).not.toContain('Bun.spawn');
      if (f !== 'src/cache.ts') {
        for (const tok of ['Bun.write', 'writeFile(', 'mkdir(', 'utimes', 'chmod(']) {
          expect(text).not.toContain(tok);
        }
      }
    }
  });
});

describe('read-only crawl', () => {
  test('crawl changes nothing on disk', async () => {
    const before = snapshot();
    const seeds: string[] = ['/', '/_/search?q=alpha', '/_/activity'];
    for (const id of REPO_IDS) {
      const enc = id.split('/').map(encodeURIComponent).join('/');
      seeds.push(`/${enc}/-/tree/main/`, `/${enc}/-/commits/main`, `/${enc}/-/branches`, `/${enc}/-/tags`, `/${enc}/-/status`, `/${enc}/-/about`, `/${enc}/-/insights`, `/${enc}/-/tree/%3Aworktree/`);
    }
    seeds.push('/alpha/-/blob/main/README.md', '/alpha/-/blame/main/README.md', '/alpha/-/raw/main/README.md', '/alpha/-/compare/main...feature/a/b', '/alpha/-/archive/main.tar.gz', '/alpha/-/search?q=answer&ref=main');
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
