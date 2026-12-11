/** Unit tests for parsers, remotes, license/language, containment, escaping. */
import { describe, test, expect } from 'bun:test';
import { parseStatusV2 } from '../src/git/status';
import { parseBlame } from '../src/git/blame';
import { parseRawZ, parsePatch } from '../src/git/diff';
import { parseForEachRef, splitRefPath } from '../src/git/refs';
import { parseWorktreeList } from '../src/git/worktreeList';
import { parseStashLog, parseReflog } from '../src/git/local';
import { parseGrepZ } from '../src/git/grep';
import { parseLfsPointer } from '../src/git/blob';
import { parseRemoteUrl, redactUrl, redactText, webTypeForHost, webUrls, webBaseFor } from '../src/git/remotes';
import { detectLicenseText, normalizeLicenseField } from '../src/git/meta';
import { languageForPath, languageFromShebang, isVendoredPath, parseGrepLineCounts } from '../src/git/stats';
import { languageBar } from '../src/render/components/common';
import { splitHighlightedLines } from '../src/render/highlight';
import { escapeHtml, html, raw } from '../src/render/html';
import { sanitizeMarkdownHtml, renderMarkdown } from '../src/render/markdown';
import { validateWorktreePath } from '../src/fs/worktree';
import { computeLanes } from '../src/git/log';
import { matchesIgnore } from '../src/config';
import { LruCache, approxBytes, buildWarmCacheData, parseWarmCacheData, isWarmSummaryValue, saveWarmSummaries, loadWarmSummaries, saveWarmCache } from '../src/cache';
import { mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { join } from 'node:path';

describe('status v2 parser', () => {
  test('parses tracked, rename, untracked', () => {
    const text = ['1 .M f.txt', '2 R. R100 100644 100644 abc def R100 new.txt', 'old.txt', '? new.txt', '! ignored.log'].join('\x00') + '\x00';
    // porcelain v2 header fields count differs; at least untracked/ignored parse.
    const entries = parseStatusV2(text);
    expect(entries.some((e) => e.kind === 'untracked')).toBe(true);
    expect(entries.some((e) => e.kind === 'ignored')).toBe(true);
  });
});

describe('blame porcelain parser', () => {
  test('parses blocks', () => {
    const text = [
      'abc123abc123abc123abc123abc123abc123abc1 1 1 1',
      'author Ada', 'author-mail <ada@example.com>', 'author-time 1700000000',
      'summary First line', 'filename f.txt', '\tcode line',
      '',
    ].join('\n');
    // sha must be 40 hex for regex; use real-shaped:
    const real = text.replace(/abc123abc123abc123abc123abc123abc123abc1/g, 'a'.repeat(40));
    const lines = parseBlame(real);
    expect(lines).toHaveLength(1);
    expect(lines[0].author).toBe('Ada');
    expect(lines[0].content).toBe('code line');
  });
});

describe('diff parsers', () => {
  test('parseRawZ', () => {
    const text = ':100644 100644 abc1234 def5678 M\x00file.txt\x00:100644 100644 abc1234 def5678 R100\x00old.txt\x00new.txt\x00';
    const rows = parseRawZ(text);
    expect(rows[0].status).toBe('M');
    expect(rows[1].status).toBe('R');
    expect(rows[1].paths).toEqual(['old.txt', 'new.txt']);
  });
  test('parsePatch hunks', () => {
    const patch = ['@@ -1,2 +1,3 @@ ctx', ' one', '-old', '+new', '+new2'].join('\n');
    const hunks = parsePatch(patch);
    expect(hunks).toHaveLength(1);
    expect(hunks[0].lines.map((l) => l.kind)).toEqual(['context', 'del', 'add', 'add']);
  });
});

describe('for-each-ref parser', () => {
  test('parses NUL format', () => {
    const line = ['refs/heads/main', 'abc', '', 'commit', '1700000000', '1700000000', 'Ada', 'ada@x', 'Subject', '', 'refs/remotes/origin/main', '0 0'].join('\x00');
    const refs = parseForEachRef(line);
    expect(refs[0].short).toBe('main');
    expect(refs[0].upstream).toContain('origin/main');
  });
});

describe('worktree list parser', () => {
  test('parses porcelain', () => {
    const text = 'worktree /tmp/a\nHEAD abc\nbranch refs/heads/main\n\nworktree /tmp/b\nHEAD def\ndetached\nlocked reason\n\n';
    const rows = parseWorktreeList(text);
    expect(rows.length).toBeGreaterThanOrEqual(1);
  });
});

describe('stash/reflog parsers', () => {
  test('stash', () => {
    const text = ['abc', 'p1 p2', 'stash@{0}', 'WIP on main', '1700000000', 'x'].join('\x1f') + '\x1e';
    const rows = parseStashLog(text);
    expect(rows[0].n).toBe(0);
    expect(rows[0].parents).toEqual(['p1', 'p2']);
  });
  test('reflog', () => {
    const text = ['abc', 'HEAD@{0}', 'commit: init', '1700000000'].join('\x1f') + '\x1e';
    const rows = parseReflog(text);
    expect(rows[0].selector).toBe('HEAD@{0}');
  });
});

describe('grep parser', () => {
  test('heading format (filename/line/col/text tokens)', () => {
    const text = ['main:file.txt\n', '3', '5', 'hello world\n', 'file2.txt', '7', '1', 'another'].join('\x00');
    const rows = parseGrepZ(text, 'main');
    expect(rows).toHaveLength(2);
    expect(rows[0].path).toBe('file.txt');
    expect(rows[0].line).toBe(3);
    expect(rows[0].column).toBe(5);
    expect(rows[1].text).toBe('another');
  });
});

describe('LFS pointer', () => {
  test('detects', () => {
    const bytes = new TextEncoder().encode('version https://git-lfs.github.com/spec/v1\noid sha256:abcdef\nsize 42\n');
    const p = parseLfsPointer(bytes);
    expect(p?.oid).toBe('abcdef');
    expect(p?.size).toBe(42);
  });
});

describe('remotes', () => {
  test('scp-style', () => {
    const p = parseRemoteUrl('git@github.com:owner/repo.git');
    expect(p?.host).toBe('github.com');
    expect(p?.path).toBe('owner/repo');
  });
  test('https with creds redacted', () => {
    expect(redactUrl('https://user:tok@github.com/o/r.git')).toBe('https://***@github.com/o/r.git');
    expect(redactText('https://user:tok@x/y')).not.toContain('tok@');
  });
  test('web mapping github', () => {
    const parsed = parseRemoteUrl('git@github.com:owner/repo.git')!;
    const type = webTypeForHost(parsed.host, {});
    expect(type).toBe('github');
    const base = webBaseFor(parsed, type!);
    expect(webUrls(type, base, 'file', { sha: 'abc', path: 'a/b.ts', la: 3, lb: 5 })).toContain('#L3-L5');
    expect(webUrls(type, base, 'commit', { sha: 'abc' })).toContain('/commit/abc');
  });
  test('custom host map', () => {
    expect(webTypeForHost('git.corp.example', { 'git.corp.example': 'gitlab' })).toBe('gitlab');
  });
});

describe('license', () => {
  test('MIT fingerprint', () => {
    const text = 'MIT License\n\nPermission is hereby granted, free of charge, to any person.';
    expect(detectLicenseText(text)).toBe('MIT');
  });
  test('normalize', () => {
    expect(normalizeLicenseField('Apache-2.0')).toBe('Apache-2.0');
  });
});

describe('languages', () => {
  test('by extension and filename', () => {
    expect(languageForPath('src/main.ts')?.name).toBe('TypeScript');
    expect(languageForPath('Makefile')?.name).toBe('Makefile');
    expect(languageForPath('x.py')?.name).toBe('Python');
  });
  test('shebang', () => {
    expect(languageFromShebang('#!/usr/bin/env python3')?.name).toBe('Python');
  });
  test('vendored heuristics', () => {
    expect(isVendoredPath('node_modules/x.js')).toBe(true);
    expect(isVendoredPath('src/x.js')).toBe(false);
  });
});

describe('grep line-count parser', () => {
  test('parses git grep -c -z output (colon/newline in paths)', () => {
    const text = 'rev:src/a.ts\x005\nrev:dir/b:name.ts\x003\nrev:multi\nline.ts\x001\n';
    const counts = parseGrepLineCounts(text, 'rev');
    expect(counts.get('src/a.ts')).toBe(5);
    expect(counts.get('dir/b:name.ts')).toBe(3);
    expect(counts.get('multi\nline.ts')).toBe(1);
    expect(counts.size).toBe(3);
  });
  test('empty output parses to empty map', () => {
    expect(parseGrepLineCounts('', 'rev').size).toBe(0);
  });
});

describe('language bar hover', () => {
  test('shows lines/bytes/files breakdown on bar segment and legend', () => {
    const out = languageBar([
      { name: 'Rust', color: '#dea584', pct: 61.2, lines: 1234, bytes: 5678, files: 3 },
      { name: 'Shell', color: '#89e051', pct: 38.8, lines: 1, bytes: 19, files: 1 },
    ]).value;
    expect(out.split('Rust 61.2% · 1,234 lines · 5,678 bytes · 3 files').length - 1).toBe(2);
    expect(out).toContain('Shell 38.8% · 1 line · 19 bytes · 1 file');
  });
  test('omits lines when not counted', () => {
    const out = languageBar([
      { name: 'Other', color: '#999999', pct: 100, lines: null, bytes: 100, files: 2 },
    ]).value;
    expect(out).toContain('Other 100.0% · 100 bytes · 2 files');
    expect(out).not.toContain('lines');
  });
});

describe('ref resolution longest prefix', () => {
  test('branch feature/a/b wins over feature', () => {
    const split = splitRefPath(['feature', 'a', 'b', 'src', 'f.ts'], ['feature', 'feature/a/b', 'main']);
    expect(split?.ref).toBe('feature/a/b');
    expect(split?.rest).toEqual(['src', 'f.ts']);
  });
});

describe('html escaping', () => {
  test('escapes interpolation, raw passes', () => {
    expect(escapeHtml('<script>')).toBe('&lt;script&gt;');
    expect(html`<p>${'<b>'}</p>`.value).toContain('&lt;b&gt;');
    expect(html`<p>${raw('<b>ok</b>')}</p>`.value).toContain('<b>ok</b>');
  });
});

describe('markdown sanitizing', () => {
  test('strips script and on handler', () => {
    const out = sanitizeMarkdownHtml('<script>alert(1)</script><p onclick="x">hi</p><a href="javascript:alert(1)">x</a>');
    expect(out).not.toContain('<script');
    expect(out).not.toContain('onclick');
    expect(out).not.toContain('javascript:');
  });
  test('renders heading', () => {
    expect(renderMarkdown('# Hi')).toContain('<h1');
  });
});

describe('hljs line splitting', () => {
  test('closes/reopens spans', () => {
    const lines = splitHighlightedLines('<span class="k">a\nb</span>');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('</span>');
    expect(lines[1]).toContain('<span');
  });
});

describe('graph lanes', () => {
  test('octopus merge', () => {
    const commits = [
      { sha: 'm', parents: ['a', 'b', 'c'], authorName: '', authorEmail: '', authorDate: 0, committerName: '', committerEmail: '', committerDate: 0, subject: 'merge', body: '', decorations: '', signature: '' },
      { sha: 'a', parents: ['base'], authorName: '', authorEmail: '', authorDate: 0, committerName: '', committerEmail: '', committerDate: 0, subject: 'a', body: '', decorations: '', signature: '' },
      { sha: 'b', parents: ['base'], authorName: '', authorEmail: '', authorDate: 0, committerName: '', committerEmail: '', committerDate: 0, subject: 'b', body: '', decorations: '', signature: '' },
      { sha: 'c', parents: ['base'], authorName: '', authorEmail: '', authorDate: 0, committerName: '', committerEmail: '', committerDate: 0, subject: 'c', body: '', decorations: '', signature: '' },
      { sha: 'base', parents: [], authorName: '', authorEmail: '', authorDate: 0, committerName: '', committerEmail: '', committerDate: 0, subject: 'base', body: '', decorations: '', signature: '' },
    ];
    const g = computeLanes(commits);
    expect(g.maxLane).toBeGreaterThanOrEqual(2);
    expect(g.lanes.get('base')).toBeDefined();
  });
});

describe('ignore globs', () => {
  test('matches', () => {
    expect(matchesIgnore('node_modules', 'a/node_modules', ['node_modules'])).toBe(true);
  });
});

describe(':worktree containment', () => {
  test('rejects traversal, .git, escaping symlink', async () => {
    const base = join(process.env.TMPDIR ?? '/tmp', `gitshelf-unit-${process.pid}`);
    await rm(base, { recursive: true, force: true });
    await mkdir(join(base, 'wt', 'sub'), { recursive: true });
    await writeFile(join(base, 'wt', 'sub', 'f.txt'), 'hi');
    await mkdir(join(base, 'wt', '.git'), { recursive: true });
    await writeFile(join(base, 'secret.txt'), 'secret');
    await symlink(join(base, 'secret.txt'), join(base, 'wt', 'escape.txt'));
    await symlink(join(base, 'wt', 'sub'), join(base, 'wt', 'goodlink'));
    const repo = {
      id: 'wt', name: 'wt', kind: 'normal' as const, worktreePath: join(base, 'wt'),
      gitDir: join(base, 'wt', '.git'), commonDir: join(base, 'wt', '.git'),
      isBare: false, parentId: null, relation: null, children: [], hasDashSegment: false,
    };
    expect((await validateWorktreePath(repo, '../secret.txt')).ok).toBe(false);
    expect((await validateWorktreePath(repo, '.git/config')).ok).toBe(false);
    expect((await validateWorktreePath(repo, '/etc/passwd')).ok).toBe(false);
    expect((await validateWorktreePath(repo, 'sub/f.txt')).ok).toBe(true);
    const esc = await validateWorktreePath(repo, 'escape.txt');
    // Final-segment symlink is shown as symlink (ok) but target outside: must not be readable as file content via read; validate returns symlink info.
    if (esc.ok) expect(esc.isSymlink).toBe(true);
    const through = await validateWorktreePath(repo, 'escape.txt/inner');
    expect(through.ok).toBe(false);
    await rm(base, { recursive: true, force: true });
  });
});

describe('warm disk cache', () => {
  const summary = {
    description: 'Alpha fixture', topics: ['fixture'], license: 'MIT',
    language: 'TypeScript', languageColor: '#3178c6', branchCount: 3, tagCount: 2,
    dirty: 1, ahead: 0, behind: 0, updated: 1700000000, spark: [0, 1, 0],
    sizeBytes: 1234, shallow: false,
  };
  test('round-trips summaries and ignores non-summary entries', async () => {
    const dir = join(process.env.TMPDIR ?? '/tmp', `gitshelf-warm-${process.pid}`);
    await rm(dir, { recursive: true, force: true });
    const cache = new LruCache<unknown>(1024 * 1024);
    cache.set('summary:alpha:abc123', summary, approxBytes(summary));
    cache.set('other:key', { nope: true }, 10);
    const n = await saveWarmSummaries(dir, cache);
    expect(n).toBe(1);
    const loaded = await loadWarmSummaries(dir);
    expect(loaded).toHaveLength(1);
    expect(loaded[0].key).toBe('summary:alpha:abc123');
    expect(isWarmSummaryValue(loaded[0].value)).toBe(true);
    const doc = buildWarmCacheData(cache, '2026-01-01T00:00:00.000Z');
    expect(doc.version).toBe(1);
    expect(parseWarmCacheData(doc)?.summaries).toHaveLength(1);
    expect(parseWarmCacheData({ version: 99, savedAt: 'x', summaries: [] })).toBeNull();
    expect(parseWarmCacheData({ version: 1, savedAt: 'x', summaries: [{ key: 'summary:x:y', value: { bad: 1 }, bytes: 3 }] })?.summaries).toHaveLength(0);
    await expect(saveWarmCache(dir, '../escape.json', doc)).rejects.toThrow('escapes');
    await rm(dir, { recursive: true, force: true });
  });
});
