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
import { languageForPath, languageFromShebang, isVendoredPath, parseGrepLineCounts, repoActivity } from '../src/git/stats';
import { languageBar } from '../src/render/components/common';
import { splitHighlightedLines } from '../src/render/highlight';
import { escapeHtml, html, raw, scriptJson, safeUrl, decodeHtmlEntities } from '../src/render/html';
import { sanitizeMarkdownHtml, renderMarkdown } from '../src/render/markdown';
import { validateWorktreePath } from '../src/fs/worktree';
import { computeLanes } from '../src/git/log';
import { fingerprint } from '../src/git/repo';
import { runGrep } from '../src/git/grep';
import { diffView } from '../src/render/components/diffview';
import type { DiffFile } from '../src/git/diff';
import { isJjRepo, type AppState, type Repo } from '../src/context';
import { validateJjArgs, ReadOnlyViolation, runJj, jjAvailable } from '../src/jj/exec';
import { jjOpShow, jjEvolog, jjCommitMeta, jjBookmarks, jjHead, jjOpLog, resolveJjRev } from '../src/jj/meta';
import { discover } from '../src/git/discover';
import { matchesIgnore, loadConfig, defaultConfig } from '../src/config';
import { LruCache, approxBytes, buildWarmCacheData, parseWarmCacheData, isWarmSummaryValue, isHomeActivityValue, saveWarmSummaries, loadWarmSummaries, loadWarmEntries, saveWarmCache, loadWarmCache } from '../src/cache';
import { makeTempRepo, gitIn } from './repo-fixture';
import { mkdir, writeFile, symlink, rm, mkdtemp, utimes, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('status v2 parser', () => {
  test('parses tracked, rename, untracked', () => {
    const text = ['1 .M f.txt', '2 R. R100 100644 100644 abc def R100 new.txt', 'old.txt', '? new.txt', '! ignored.log'].join('\x00') + '\x00';
    // porcelain v2 header fields count differs; at least untracked/ignored parse.
    const entries = parseStatusV2(text);
    expect(entries.some((e) => e.kind === 'untracked')).toBe(true);
    expect(entries.some((e) => e.kind === 'ignored')).toBe(true);
  });
  // Real-shaped lines (verified against git status --porcelain=v2 -z):
  // ordinary path is field 9, rename path is field 10 plus an orig token,
  // unmerged path is field 11. Paths may themselves contain spaces.
  const h1 = 'a'.repeat(40);
  const h2 = 'b'.repeat(40);
  const h3 = 'c'.repeat(40);
  test('parses real-shaped ordinary entry with spaces in path', () => {
    const text = `1 .M N... 100644 100644 100644 ${h1} ${h2} my file.txt\x00`;
    const entries = parseStatusV2(text);
    expect(entries).toHaveLength(1);
    expect(entries[0].path).toBe('my file.txt');
    expect(entries[0].x).toBe('.');
    expect(entries[0].y).toBe('M');
    expect(entries[0].state).toBe('modified');
    expect(entries[0].kind).toBe('tracked');
  });
  test('parses real-shaped rename with spaced new and old paths', () => {
    const text = `2 R. N... 100644 100644 100644 ${h1} ${h2} R100 new name.txt\x00old name.txt\x00`;
    const entries = parseStatusV2(text);
    expect(entries).toHaveLength(1);
    expect(entries[0].path).toBe('new name.txt');
    expect(entries[0].origPath).toBe('old name.txt');
    expect(entries[0].x).toBe('R');
    expect(entries[0].state).toBe('staged');
  });
  test('malformed short rename line is skipped and resyncs', () => {
    const text = ['2 R.', 'orig.txt', '? untracked.txt'].join('\x00') + '\x00';
    const entries = parseStatusV2(text);
    expect(entries).toHaveLength(1);
    expect(entries[0].kind).toBe('untracked');
    expect(entries[0].path).toBe('untracked.txt');
  });
  test('rename missing its orig token falls back to the new path', () => {
    const text = `2 R. N... 100644 100644 100644 ${h1} ${h2} R100 new.txt\x00`;
    const entries = parseStatusV2(text);
    expect(entries).toHaveLength(1);
    expect(entries[0].path).toBe('new.txt');
    expect(entries[0].origPath).toBe('new.txt');
  });
  test('parses real-shaped unmerged entry as conflicted', () => {
    const text = `u UU N... 100644 100644 100644 100644 ${h1} ${h2} ${h3} conflict file.txt\x00`;
    const entries = parseStatusV2(text);
    expect(entries).toHaveLength(1);
    expect(entries[0].kind).toBe('conflicted');
    expect(entries[0].path).toBe('conflict file.txt');
    expect(entries[0].state).toBe('conflicted');
  });
  test('header lines and truncated tracked lines produce no entries', () => {
    const text = ['# branch.head main', '1 .M', '?'].join('\x00') + '\x00';
    expect(parseStatusV2(text)).toHaveLength(0);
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
  test('parses porcelain into exactly two rows with exact fields', () => {
    const text = 'worktree /tmp/a\nHEAD abc\nbranch refs/heads/main\n\nworktree /tmp/b\nHEAD def\ndetached\nlocked reason\n\n';
    const rows = parseWorktreeList(text);
    expect(rows).toHaveLength(2);
    expect(rows[0].path).toBe('/tmp/a');
    expect(rows[0].head).toBe('abc');
    expect(rows[0].branch).toBe('refs/heads/main');
    expect(rows[0].detached).toBe(false);
    expect(rows[0].locked).toBeNull();
    expect(rows[1].path).toBe('/tmp/b');
    expect(rows[1].head).toBe('def');
    expect(rows[1].branch).toBeNull();
    expect(rows[1].detached).toBe(true);
    expect(rows[1].locked).toBe('reason');
  });
  test('parses -z form into exactly two rows (paths may contain spaces)', () => {
    const text = 'worktree /tmp/a dir\x00HEAD abc\x00branch refs/heads/main\x00\x00worktree /tmp/b\x00HEAD def\x00detached\x00locked reason\x00\x00';
    const rows = parseWorktreeList(text);
    expect(rows).toHaveLength(2);
    expect(rows[0].path).toBe('/tmp/a dir');
    expect(rows[1].path).toBe('/tmp/b');
    expect(rows[1].detached).toBe(true);
    expect(rows[1].locked).toBe('reason');
  });
  test('bare and prunable rows parse exactly', () => {
    const text = 'worktree /tmp/bare\nHEAD abc\nbare\n\nworktree /tmp/gone\nHEAD def\nbranch refs/heads/x\nprunable gitdir file points to non-existent location\n\n';
    const rows = parseWorktreeList(text);
    expect(rows).toHaveLength(2);
    expect(rows[0].bare).toBe(true);
    expect(rows[1].prunable).toContain('non-existent');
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
  test('unknown host yields null web type and null urls', () => {
    expect(webTypeForHost('unknown.example.com', {})).toBeNull();
    expect(webTypeForHost('git.corp.example', {})).toBeNull();
    expect(webUrls(null, 'https://unknown.example.com/o/r', 'commit', { sha: 'abc' })).toBeNull();
    expect(webUrls('github', null, 'commit', { sha: 'abc' })).toBeNull();
  });
  test('bogus host-map type yields null (no fabricated template)', () => {
    expect(webTypeForHost('git.corp.example', { 'git.corp.example': 'bogus-type' })).toBeNull();
    const bogus = 'bogus-type' as unknown as Parameters<typeof webUrls>[0];
    expect(webUrls(bogus, 'https://git.corp.example/o/r', 'commit', { sha: 'abc' })).toBeNull();
  });
  test('known host families map exactly', () => {
    expect(webTypeForHost('gitlab.com', {})).toBe('gitlab');
    expect(webTypeForHost('git.sr.ht', {})).toBe('sourcehut');
    expect(webTypeForHost('codeberg.org', {})).toBe('gitea');
    expect(webTypeForHost('bitbucket.org', {})).toBe('bitbucket');
    expect(webTypeForHost('dev.azure.com', {})).toBe('azure');
  });
});

describe('license', () => {
  test('MIT fingerprint', () => {
    const text = 'MIT License\n\nPermission is hereby granted, free of charge, to any person.';
    expect(detectLicenseText(text)).toBe('MIT');
  });
  test('Apache-2.0 fingerprint', () => {
    const text = 'Apache License\nVersion 2.0, January 2004\nhttp://www.apache.org/licenses/\n';
    expect(detectLicenseText(text)).toBe('Apache-2.0');
  });
  test('GPL-3.0 and GPL-2.0 fingerprints', () => {
    expect(detectLicenseText('GNU GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007\n')).toBe('GPL-3.0');
    expect(detectLicenseText('GNU GENERAL PUBLIC LICENSE\nVersion 2, June 1991\n')).toBe('GPL-2.0');
  });
  test('BSD-3-Clause fingerprint needs both phrases', () => {
    const text = 'Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met: Neither the name of the copyright holder is used to endorse products.';
    expect(detectLicenseText(text)).toBe('BSD-3-Clause');
  });
  test('ISC and Unlicense fingerprints', () => {
    expect(detectLicenseText('ISC License\nPermission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted.')).toBe('ISC');
    expect(detectLicenseText('This is free and unencumbered software released into the public domain.')).toBe('Unlicense');
  });
  test('negative cases return null', () => {
    expect(detectLicenseText('All rights reserved. Proprietary software.')).toBeNull();
    expect(detectLicenseText('MIT License\n\nSome other terms follow.')).toBeNull();
    expect(detectLicenseText('')).toBeNull();
    expect(detectLicenseText('Apache License\nVersion 1.1, 1999\n')).toBeNull();
  });
  test('normalize', () => {
    expect(normalizeLicenseField('Apache-2.0')).toBe('Apache-2.0');
    expect(normalizeLicenseField('GPL-3.0-only')).toBe('GPL-3.0');
    expect(normalizeLicenseField('BSD-3-Clause')).toBe('BSD-3-Clause');
    expect(normalizeLicenseField('mit')).toBe('MIT');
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
  test('escapeHtml escapes all five specials, ampersand first', () => {
    expect(escapeHtml('&<>"\'')).toBe('&amp;&lt;&gt;&quot;&#39;');
    expect(escapeHtml('&lt;already&gt;')).toBe('&amp;lt;already&amp;gt;');
    expect(escapeHtml('plain text')).toBe('plain text');
  });
  test('scriptJson cannot break out of a script element', () => {
    const payload = scriptJson({ x: '</script><script>alert(1)</script>&' }).value;
    expect(payload).not.toContain('</script>');
    expect(payload).not.toContain('<');
    expect(payload).toContain('\\u003c/script\\u003e');
    expect(payload).toContain('\\u0026');
    expect(JSON.parse(payload)).toEqual({ x: '</script><script>alert(1)</script>&' });
  });
  test('scriptJson handles undefined and line separators', () => {
    expect(scriptJson(undefined).value).toBe('null');
    expect(scriptJson('a\u2028b\u2029c').value).not.toContain('\u2028');
    expect(scriptJson('a\u2028b\u2029c').value).not.toContain('\u2029');
  });
  test('decodeHtmlEntities decodes numeric and named references', () => {
    expect(decodeHtmlEntities('&#106;&#x6a;')).toBe('jj');
    expect(decodeHtmlEntities('java&Tab;script&colon;x')).toBe('java\tscript:x');
    expect(decodeHtmlEntities('&unknownentity;')).toBe('&unknownentity;');
    expect(decodeHtmlEntities('a &amp; b &lt; c')).toBe('a & b < c');
  });
  test('decodeHtmlEntities decodes uppercase &#X…; references', () => {
    expect(decodeHtmlEntities('&#X6A;')).toBe('j');
  });
});

describe('safeUrl', () => {
  const cases: Array<[string, string]> = [
    ['https://example.com/x', 'https://example.com/x'],
    ['http://example.com', 'http://example.com'],
    ['mailto:ada@example.com', 'mailto:ada@example.com'],
    ['/relative/path', '/relative/path'],
    ['relative/path', 'relative/path'],
    ['#fragment', '#fragment'],
    ['?query=1', '?query=1'],
    ['javascript:alert(1)', '#'],
    ['JaVaScRiPt:alert(1)', '#'],
    ['java\tscript:alert(1)', '#'],
    ['\u0001 javascript:alert(1)', '#'],
    ['&#106;avascript:alert(1)', '#'],
    ['java&Tab;script:alert(1)', '#'],
    ['data:text/html,<script>alert(1)</script>', '#'],
    ['data:image/png;base64,AAA', '#'],
    ['vbscript:msgbox(1)', '#'],
    ['//evil.example.com/x', '#'],
    ['/\\evil.example.com', '#'],
    ['\\\\evil.example.com', '#'],
    ['', '#'],
    ['   ', '#'],
  ];
  for (const [input, expected] of cases) {
    test(`safeUrl(${JSON.stringify(input)}) is ${JSON.stringify(expected)}`, () => {
      expect(safeUrl(input)).toBe(expected);
    });
  }
  test('protocol-relative allowed only when requested', () => {
    expect(safeUrl('//example.com/x', { allowProtocolRelative: true })).toBe('//example.com/x');
  });
});

describe('markdown sanitizing', () => {
  test('strips script and on handler', () => {
    const out = sanitizeMarkdownHtml('<script>alert(1)</script><p onclick="x">hi</p><a href="javascript:alert(1)">x</a>');
    expect(out).not.toContain('<script');
    expect(out).not.toContain('onclick');
    expect(out).not.toContain('javascript:');
  });
  // [input, exact sanitized output] — verified against sanitizeMarkdownHtml.
  const cases: Array<[string, string]> = [
    ['<svg onload=alert(1)><circle/></svg>text', 'text'],
    ['<math><mi>x</mi></math>ok', 'ok'],
    ['<style>body{color:red}</style>ok', 'ok'],
    ['<meta http-equiv="refresh" content="0;url=javascript:alert(1)">ok', 'ok'],
    ['<a href="&#106;avascript:alert(1)">x</a>', '<a href="#">x</a>'],
    ['<a href="java&Tab;script:alert(1)">x</a>', '<a href="#">x</a>'],
    ['<a href="data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==">x</a>', '<a href="#">x</a>'],
    ['<img src="data:image/png;base64,AAA" alt="x">', '<img src="#" alt="x">'],
    ["<p onclick='x'>hi</p>", '<p>hi</p>'],
    ['<p onclick=x>hi</p>', '<p>hi</p>'],
    ['<img src=x onerror=alert(1)>', '<img src="x">'],
    ['<iframe srcdoc="<script>alert(1)</script>"></iframe>ok', 'ok'],
    ['<form action="javascript:alert(1)"><input type="submit"></form>after', 'after'],
    ['<object data="data:text/html,x"></object>ok', 'ok'],
    ['<embed src="x.swf">ok', 'ok'],
    ['<base href="https://evil.example/">ok', 'ok'],
    ['<title>t</title>ok', 'ok'],
    ['<details open ontoggle=alert(1)><summary>s</summary>d</details>', '<details open><summary>s</summary>d</details>'],
    ['<a href="https://example.com" title="t">x</a>', '<a href="https://example.com" title="t">x</a>'],
    ['<img src="https://e.example/x.png" alt="a" width="10" onerror="x">', '<img src="https://e.example/x.png" alt="a" width="10">'],
    ['<input type="checkbox" checked disabled>', '<input type="checkbox" checked disabled>'],
    ['<<script>alert(1);//<</script>', '&lt;'],
  ];
  for (const [input, expected] of cases) {
    test(`sanitizes ${JSON.stringify(input.slice(0, 40))}`, () => {
      const out = sanitizeMarkdownHtml(input);
      expect(out).toBe(expected);
      expect(out).not.toContain('<script');
      expect(out).not.toContain('onerror');
      expect(out).not.toContain('javascript:');
      expect(out).not.toContain('onclick');
      expect(out).not.toContain('ontoggle');
    });
  }
  test('non-checkbox input is escaped, not emitted live', () => {
    const out = sanitizeMarkdownHtml('<input type="text" value="x">');
    expect(out).not.toContain('<input');
    expect(out).toContain('&lt;input');
  });
  test('unknown svg-adjacent tags are escaped as text', () => {
    const out = sanitizeMarkdownHtml('<animate onbegin=alert(1)>x');
    expect(out).not.toContain('<animate');
    expect(out).toContain('&lt;animate');
  });
  test('renders heading', () => {
    expect(renderMarkdown('# Hi')).toContain('<h1');
  });
  test('renderMarkdown escapes raw html and unsafe links end-to-end', () => {
    const out = renderMarkdown('# T\n\n<script>alert(1)</script>\n\n[x](javascript:alert(1))');
    expect(out).not.toContain('<script');
    expect(out).toContain('href="#"');
  });
  test('renderMarkdown does not throw on malformed percent URL', () => {
    const rewritten = renderMarkdown('[x](100%.md)', (url) => `/resolved/${url}`);
    expect(rewritten).toContain('/resolved/100%.md');
    const plain = renderMarkdown('[x](100%.md)');
    expect(plain).toContain('href="100%.md"');
    expect(() => renderMarkdown('[x](%E0%A4%A)', (url) => `/r/${url}`)).not.toThrow();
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
    // Exact assignment: merge on lane 0, first parent 'a' inherits lane 0,
    // extra parents 'b'/'c' get lanes 1/2, and 'base' arrives on lane 0.
    expect(g.maxLane).toBe(2);
    expect(g.lanes.get('m')).toBe(0);
    expect(g.lanes.get('a')).toBe(0);
    expect(g.lanes.get('b')).toBe(1);
    expect(g.lanes.get('c')).toBe(2);
    expect(g.lanes.get('base')).toBe(0);
    expect(g.edges).toEqual([
      { fromSha: 'm', toSha: 'a', fromLane: 0, toLane: 0 },
      { fromSha: 'm', toSha: 'b', fromLane: 0, toLane: 1 },
      { fromSha: 'm', toSha: 'c', fromLane: 0, toLane: 2 },
      { fromSha: 'a', toSha: 'base', fromLane: 0, toLane: 0 },
      { fromSha: 'b', toSha: 'base', fromLane: 1, toLane: 0 },
      { fromSha: 'c', toSha: 'base', fromLane: 2, toLane: 0 },
    ]);
  });
  test('linear history stays on lane 0 with no extra lanes', () => {
    const mk = (sha: string, parents: string[]) => ({
      sha, parents, authorName: '', authorEmail: '', authorDate: 0,
      committerName: '', committerEmail: '', committerDate: 0,
      subject: sha, body: '', decorations: '', signature: '',
    });
    const g = computeLanes([mk('c3', ['c2']), mk('c2', ['c1']), mk('c1', [])]);
    expect(g.maxLane).toBe(0);
    expect([...g.lanes.values()]).toEqual([0, 0, 0]);
    expect(g.edges).toHaveLength(2);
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
  test('round-trips home activity and rejects malformed values', async () => {
    const dir = join(process.env.TMPDIR ?? '/tmp', `gitshelf-warm-activity-${process.pid}`);
    await rm(dir, { recursive: true, force: true });
    const cache = new LruCache<unknown>(1024 * 1024);
    const activity = { mine: true, heat: [['2026-12-09', 3], ['2026-12-10', 1]] as Array<[string, number]> };
    cache.set('home:alpha:abc:ada@example.com', activity, approxBytes(activity));
    cache.set('home:bad:abc:x', { mine: 'yes', heat: [] }, 10);
    cache.set('other:key', { nope: true }, 10);
    const doc = buildWarmCacheData(cache, '2026-01-01T00:00:00.000Z');
    expect(doc.summaries).toHaveLength(0);
    expect(doc.activity).toHaveLength(1);
    expect(doc.activity[0]?.key).toBe('home:alpha:abc:ada@example.com');
    const parsed = parseWarmCacheData(doc);
    expect(parsed?.activity).toHaveLength(1);
    await saveWarmCache(dir, 'warm.json', doc);
    const loaded = await loadWarmEntries(dir);
    expect(loaded.summaries).toHaveLength(0);
    expect(loaded.activity).toHaveLength(1);
    expect(isHomeActivityValue(loaded.activity[0]?.value)).toBe(true);
    await rm(dir, { recursive: true, force: true });
  });
  test('home activity guard', () => {
    expect(isHomeActivityValue({ mine: true, heat: [] })).toBe(true);
    expect(isHomeActivityValue({ mine: false, heat: [['2026-01-02', 2]] })).toBe(true);
    expect(isHomeActivityValue({ mine: true, heat: [['2026-02-30', 1]] })).toBe(false);
    expect(isHomeActivityValue({ mine: true, heat: [['2026-01-02', -1]] })).toBe(false);
    expect(isHomeActivityValue({ mine: true, heat: [['2026-01-02', 1.5]] })).toBe(false);
    expect(isHomeActivityValue({ mine: 'yes', heat: [] })).toBe(false);
    expect(isHomeActivityValue({ mine: true, heat: [['2026-01-02']] })).toBe(false);
    expect(isHomeActivityValue(null)).toBe(false);
  });
});

describe('repo activity walk', () => {
  test('returns aligned stamps and authors, newest first, capped', async () => {
    const t = await makeTempRepo('gitshelf-activity-');
    try {
      await t.write('a.txt', 'a');
      t.commitAll('one');
      await t.write('b.txt', 'b');
      t.commitAll('two');
      const all = await repoActivity(t.repo);
      expect(all.stamps.length).toBeGreaterThanOrEqual(2);
      expect(all.authors).toHaveLength(all.stamps.length);
      expect(all.authors.every((e) => e === 'ada@example.com')).toBe(true);
      const capped = await repoActivity(t.repo, 1);
      expect(capped.stamps).toHaveLength(1);
      expect(capped.stamps[0]).toBe(all.stamps[0]);
    } finally {
      await rm(t.dir, { recursive: true, force: true });
    }
  });
});

describe('diff payload language', () => {
  const repo = {
    id: 'alpha', name: 'alpha', kind: 'normal' as const, worktreePath: '/tmp/alpha',
    gitDir: '/tmp/alpha/.git', commonDir: '/tmp/alpha/.git',
    isBare: false, parentId: null, relation: null, children: [], hasDashSegment: false,
  };
  const file: DiffFile = {
    status: 'M', oldPath: 'src/a.ts', newPath: 'src/a.ts',
    oldMode: '100644', newMode: '100644',
    oldSha: 'a'.repeat(40), newSha: 'b'.repeat(40), similarity: 100,
    added: 1, deleted: 1, binary: false, patch: '', truncated: false,
    hunks: [{
      header: '@@ -1 +1 @@', context: '',
      lines: [
        { kind: 'del', text: '</script><script>alert(1)</script>', oldNo: 1, newNo: 0 },
        { kind: 'add', text: 'new line', oldNo: 0, newNo: 1 },
        { kind: 'context', text: 'ctx', oldNo: 2, newNo: 2 },
      ],
    }],
  };
  test('diff script payload carries lang from langForFile', () => {
    const out = diffView(repo, [file], {
      ctxTag: 'main',
      langForFile: (p: string) => (p.endsWith('.ts') ? 'typescript' : ''),
    }).value;
    const m = /<script type="application\/json" class="diff-src">(.*?)<\/script>/s.exec(out);
    expect(m).not.toBeNull();
    const payload = JSON.parse(m![1]) as { old: string[]; new: string[]; lang: string };
    expect(payload.lang).toBe('typescript');
    expect(payload.old).toEqual(['</script><script>alert(1)</script>', 'ctx']);
    expect(payload.new).toEqual(['new line', 'ctx']);
    // The </script> inside diff text must be unicode-escaped in the payload.
    expect(m![1]).not.toContain('</script>');
    expect(m![1]).toContain('\\u003c/script\\u003e');
  });
  test('diff payload lang defaults to empty string', () => {
    const out = diffView(repo, [file], { ctxTag: 'main' }).value;
    expect(out).toContain('"lang":""');
  });
});

describe('LRU cache bounds', () => {
  test('evicts least recently used entry, get() refreshes recency', () => {
    const cache = new LruCache<string>(100);
    cache.set('a', 'A', 40);
    cache.set('b', 'B', 40);
    expect(cache.get('a')).toBe('A');
    cache.set('c', 'C', 40);
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe('A');
    expect(cache.get('c')).toBe('C');
    expect(cache.size).toBe(2);
  });
  test('oversize entry is not stored', () => {
    const cache = new LruCache<string>(100);
    cache.set('big', 'BIG', 101);
    expect(cache.get('big')).toBeUndefined();
    expect(cache.size).toBe(0);
  });
  test('oversize update preserves the existing entry and totals', () => {
    const cache = new LruCache<string>(100);
    cache.set('k', 'old', 10);
    cache.set('k', 'new', 9999);
    expect(cache.get('k')).toBe('old');
    cache.set('other', 'O', 90);
    expect(cache.size).toBe(2);
  });
  test('invalid byte counts are rejected without poisoning totals', () => {
    const cache = new LruCache<string>(100);
    cache.set('k', 'old', 10);
    cache.set('k', 'nan', Number.NaN);
    cache.set('n', 'neg', -5);
    cache.set('inf', 'inf', Number.POSITIVE_INFINITY);
    expect(cache.get('k')).toBe('old');
    expect(cache.get('n')).toBeUndefined();
    expect(cache.size).toBe(1);
    cache.set('fill', 'F', 90);
    expect(cache.size).toBe(2);
  });
  test('delete frees budget; clear resets', () => {
    const cache = new LruCache<string>(100);
    cache.set('a', 'A', 80);
    cache.set('b', 'B', 20);
    cache.delete('a');
    cache.set('c', 'C', 80);
    expect(cache.get('b')).toBe('B');
    expect(cache.get('c')).toBe('C');
    cache.clear();
    expect(cache.size).toBe(0);
    cache.set('d', 'D', 100);
    expect(cache.get('d')).toBe('D');
  });
  test('getValidated with failing guard does not refresh recency', () => {
    const cache = new LruCache<unknown>(100);
    cache.set('a', { good: true }, 40);
    cache.set('b', { good: true }, 40);
    const guard = (v: unknown): v is { good: boolean } =>
      typeof v === 'object' && v !== null && (v as { good?: unknown }).good === true;
    cache.getValidated('a', (_v: unknown): _v is { good: boolean } => false);
    cache.set('c', { good: true }, 40);
    // 'a' stayed oldest, so it was evicted.
    expect(cache.getValidated('a', guard)).toBeUndefined();
    expect(cache.getValidated('b', guard)).toEqual({ good: true });
  });
  test('approxBytes covers strings, values and circular input', () => {
    expect(approxBytes('abcd')).toBe(8);
    expect(approxBytes(undefined)).toBe(1024);
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    expect(approxBytes(circular)).toBe(1024);
  });
});

describe('loadConfig', () => {
  test('missing default config yields defaults under HOME', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gitshelf-config-'));
    const oldHome = process.env.HOME;
    try {
      process.env.HOME = dir;
      const cfg = await loadConfig([]);
      expect(cfg.port).toBe(7777);
      expect(cfg.root).toBe(`${dir}/workdir`);
      expect(cfg.depth).toBe(6);
    } finally {
      if (oldHome === undefined) { delete process.env.HOME; } else { process.env.HOME = oldHome; }
      await rm(dir, { recursive: true, force: true });
    }
  });
  test('explicit missing config file is an error, distinct from missing default', async () => {
    await expect(loadConfig(['--config', '/nonexistent/gitshelf/nope.json']))
      .rejects.toThrow('Config file not found');
  });
  test('malformed JSON config is an error', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gitshelf-config-'));
    const file = join(dir, 'bad.json');
    await writeFile(file, '{not json');
    try {
      await expect(loadConfig(['--config', file])).rejects.toThrow('Invalid JSON in config file');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test('non-object JSON config is an error', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gitshelf-config-'));
    const file = join(dir, 'arr.json');
    await writeFile(file, '[1, 2, 3]');
    const file2 = join(dir, 'null.json');
    await writeFile(file2, 'null');
    try {
      await expect(loadConfig(['--config', file])).rejects.toThrow('expected a JSON object');
      await expect(loadConfig(['--config', file2])).rejects.toThrow('expected a JSON object');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test('JSON keys apply, CLI overrides file, wrong-typed keys ignored', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gitshelf-config-'));
    const file = join(dir, 'config.json');
    await writeFile(file, JSON.stringify({
      port: 1111, depth: 3, root: '/from/file',
      hostMap: { 'git.corp.example': 'gitlab', bad: 42 },
      ignore: ['from-file'], noDiskCache: true,
    }));
    try {
      const cfg = await loadConfig(['--config', file, '--port', '2222']);
      expect(cfg.port).toBe(2222);
      expect(cfg.depth).toBe(3);
      expect(cfg.root).toBe('/from/file');
      expect(cfg.hostMap['git.corp.example']).toBe('gitlab');
      expect(cfg.hostMap['bad']).toBeUndefined();
      expect(cfg.ignore).toEqual(['from-file']);
      expect(cfg.noDiskCache).toBe(true);
      const wrongTypes = join(dir, 'wrong.json');
      await writeFile(wrongTypes, JSON.stringify({ port: '9999', depth: '3' }));
      const cfg2 = await loadConfig(['--config', wrongTypes]);
      expect(cfg2.port).toBe(7777);
      expect(cfg2.depth).toBe(6);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test('unknown flag and positional argument are errors', async () => {
    await expect(loadConfig(['--bogus'])).rejects.toThrow('Unknown flag: --bogus');
    await expect(loadConfig(['somewhere'])).rejects.toThrow('Unexpected argument: somewhere');
  });
  test('missing flag values are errors, including --root --port', async () => {
    await expect(loadConfig(['--root'])).rejects.toThrow('Missing value for --root');
    await expect(loadConfig(['--root', '--port', '1234'])).rejects.toThrow('Missing value for --root');
    await expect(loadConfig(['--port'])).rejects.toThrow('Missing value for --port');
  });
  test('--root with --port 0 is accepted (ephemeral port)', async () => {
    const cfg = await loadConfig(['--root', '/tmp/somewhere', '--port', '0']);
    expect(cfg.root).toBe('/tmp/somewhere');
    expect(cfg.port).toBe(0);
  });
  test('invalid port values are rejected', async () => {
    for (const v of ['abc', '70000', '-1', '1.5']) {
      await expect(loadConfig(['--port', v])).rejects.toThrow('Invalid --port');
    }
  });
  test('invalid depth and rescan values are rejected', async () => {
    for (const v of ['-1', 'abc', '2.5']) {
      await expect(loadConfig(['--depth', v])).rejects.toThrow('Invalid --depth');
    }
    for (const v of ['-5', 'abc']) {
      await expect(loadConfig(['--rescan-interval', v])).rejects.toThrow('Invalid --rescan-interval');
    }
  });
  test('--host-map validation', async () => {
    const cfg = await loadConfig(['--host-map', 'git.corp.example=gitlab']);
    expect(cfg.hostMap['git.corp.example']).toBe('gitlab');
    await expect(loadConfig(['--host-map', 'noequals'])).rejects.toThrow('Invalid --host-map');
    await expect(loadConfig(['--host-map', '=github'])).rejects.toThrow('Invalid --host-map');
    await expect(loadConfig(['--host-map', 'host='])).rejects.toThrow('Invalid --host-map');
    const bogus = await loadConfig(['--host-map', 'git.corp.example=bogus-type']);
    expect(webTypeForHost('git.corp.example', bogus.hostMap)).toBeNull();
  });
  test('--ignore appends to defaults', async () => {
    const cfg = await loadConfig(['--ignore', 'my-glob']);
    expect(cfg.ignore).toContain('my-glob');
    expect(cfg.ignore).toContain('node_modules');
  });
});

describe('warm cache forgery resistance', () => {
  const validSummary = {
    description: 'Forged?', topics: ['x'], license: 'MIT',
    language: 'TypeScript', languageColor: '#3178c6', branchCount: 1, tagCount: 0,
    dirty: 0, ahead: 0, behind: 0, updated: 1700000000, spark: [1],
    sizeBytes: 10, shallow: false,
  };
  test('corrupt bytes on disk load as empty', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gitshelf-warmcorrupt-'));
    try {
      await writeFile(join(dir, 'warm.json'), new Uint8Array([0xff, 0x00, 0xfe, 0x7b, 0x22]));
      expect(await loadWarmSummaries(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test('missing warm file loads as empty', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'gitshelf-warmmissing-'));
    try {
      expect(await loadWarmSummaries(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test('persisted byte counts are never trusted (recomputed)', () => {
    const doc = {
      version: 1, savedAt: '2026-01-01T00:00:00.000Z',
      summaries: [{ key: 'summary:alpha:fp1', value: validSummary, bytes: 1 }],
    };
    const parsed = parseWarmCacheData(doc);
    expect(parsed?.summaries).toHaveLength(1);
    expect(parsed!.summaries[0].bytes).toBe(approxBytes(validSummary));
    expect(parsed!.summaries[0].bytes).not.toBe(1);
  });
  test('duplicate and non-summary keys are dropped', () => {
    const doc = {
      version: 1, savedAt: 'x',
      summaries: [
        { key: 'summary:alpha:fp1', value: validSummary, bytes: 5 },
        { key: 'summary:alpha:fp1', value: { ...validSummary, description: 'second' }, bytes: 5 },
        { key: 'evil:alpha:fp1', value: validSummary, bytes: 5 },
        { key: 'summary:beta:fp2', value: { bad: true }, bytes: 5 },
      ],
    };
    const parsed = parseWarmCacheData(doc);
    expect(parsed?.summaries).toHaveLength(1);
    expect((parsed!.summaries[0].value as { description: string }).description).toBe('Forged?');
  });
  test('isWarmSummaryValue rejects malformed shapes', () => {
    expect(isWarmSummaryValue(validSummary)).toBe(true);
    expect(isWarmSummaryValue({ ...validSummary, spark: 'nope' })).toBe(false);
    expect(isWarmSummaryValue({ ...validSummary, topics: [1, 2] })).toBe(false);
    expect(isWarmSummaryValue({ ...validSummary, branchCount: '3' })).toBe(false);
    expect(isWarmSummaryValue(null)).toBe(false);
    expect(isWarmSummaryValue([validSummary])).toBe(false);
  });
  test('loadWarmCache refuses paths escaping the cache dir', async () => {
    await expect(loadWarmCache('/tmp/gitshelf-warm-escape', '../escape.json')).rejects.toThrow('escapes');
  });
});

describe('fingerprint memo TTL and invalidation', () => {
  test('memoized within 2s, changes after expiry when refs or index move', async () => {
    const tmp = await makeTempRepo('gitshelf-fingerprint-');
    try {
      await tmp.write('f.txt', 'one\n');
      tmp.commitAll('one');
      const state: AppState = {
        config: defaultConfig(), repos: [], byId: new Map(), byWorktree: new Map(),
        cache: new LruCache<unknown>(1024 * 1024), fingerprintMemo: new Map(),
        lastScan: new Date(0), appJs: '', hljsJs: '', appCss: '', hljsCss: '',
        iconsSvg: '', fonts: {}, staticHash: '', meEmails: [], scanCount: 0,
      };
      const first = await fingerprint(state, tmp.repo);
      await tmp.write('f.txt', 'one\ntwo\n');
      tmp.commitAll('two');
      // Within the memo window the cached fingerprint is returned as-is.
      expect(await fingerprint(state, tmp.repo)).toBe(first);
      // After expiry the moved ref busts the fingerprint.
      state.fingerprintMemo.set(tmp.repo.id, { at: Date.now() - 5000, value: first });
      const second = await fingerprint(state, tmp.repo);
      expect(second).not.toBe(first);
      // An index mtime change (staging state) also busts it after expiry.
      const future = new Date(Date.now() + 10000);
      await utimes(join(tmp.dir, '.git', 'index'), future, future);
      state.fingerprintMemo.set(tmp.repo.id, { at: Date.now() - 5000, value: second });
      const third = await fingerprint(state, tmp.repo);
      expect(third).not.toBe(second);
    } finally {
      await rm(tmp.dir, { recursive: true, force: true });
    }
  });
});

describe('grep caps', () => {
  test('file cap 200 and match cap 1000 both truncate', async () => {
    const tmp = await makeTempRepo('gitshelf-grep-');
    try {
      for (let i = 0; i < 205; i++) {
        await tmp.write(`f${i}.txt`, 'needle a\nneedle b\nneedle c\n');
      }
      for (let i = 0; i < 25; i++) {
        await tmp.write(`big${i}.txt`, 'manyunique\n'.repeat(60));
      }
      tmp.commitAll('grep fixtures');
      const byFile = await runGrep(tmp.repo, { query: 'needle', ref: 'main' });
      expect(byFile.truncated).toBe(true);
      expect(new Set(byFile.matches.map((m) => m.path)).size).toBe(200);
      expect(byFile.matches).toHaveLength(600);
      const many = await runGrep(tmp.repo, { query: 'manyunique', ref: 'main' });
      expect(many.truncated).toBe(true);
      expect(many.matches).toHaveLength(1000);
      expect(new Set(many.matches.map((m) => m.path)).size).toBeLessThanOrEqual(25);
      const small = await runGrep(tmp.repo, { query: 'needle a', ref: 'main', path: 'f0.txt' });
      expect(small.truncated).toBe(false);
      expect(small.matches).toHaveLength(1);
    } finally {
      await rm(tmp.dir, { recursive: true, force: true });
    }
  });
});

describe('jj read-only validator', () => {
  // Every allowlisted read-only form (see SIMPLE_ALLOWED / SUB_ALLOWED in
  // src/jj/exec.ts) must pass without throwing; templates/values that merely
  // contain dangerous-looking letters after a value-taking option are fine.
  const allowed: string[][] = [
    ['--version'],
    ['-V'],
    ['version'],
    ['root'],
    ['log', '--no-graph', '-r', '@', '-T', 'json({"x" => 1})'],
    ['log', '-n', '10', '-r', 'main'],
    ['log', '-Ttemplate-with-i-and-R-letters'],
    ['show', 'abc123'],
    ['diff', '-r', '@-', '@'],
    ['status'],
    ['evolog', '-r', '@'],
    ['interdiff'],
    ['help'],
    ['help', 'log'],
    ['file', 'list'],
    ['file', 'show', 'f.txt'],
    ['file', 'annotate', 'f.txt'],
    ['file', 'search', 'pattern'],
    ['bookmark', 'list', '-a'],
    ['tag', 'list'],
    ['op', 'log', '-n', '5'],
    ['operation', 'show', 'abc123'],
    ['op', 'diff', 'abc123'],
    ['workspace', 'list'],
    ['workspace', 'root'],
    ['config', 'list'],
    ['config', 'get', 'user.name'],
    ['git', 'root'],
    ['git', 'remote', 'list'],
    // Option scanning stops at '--': what follows is a path, not a flag.
    ['log', '--', '-weird-file.txt'],
    ['log', '--', '--config'],
  ];
  for (const args of allowed) {
    test(`accepts ${JSON.stringify(args)}`, () => {
      expect(() => validateJjArgs(args)).not.toThrow();
    });
  }

  // Write subcommands, non-allowlisted subcommand forms, dangerous global
  // options, caller-supplied -R/--repository, interactive flags, and
  // control characters must all be rejected before anything is spawned.
  const rejected: string[][] = [
    [],
    ['git', 'push', 'origin', 'main'],
    ['git', 'fetch'],
    ['git', 'remote', 'add', 'x', 'y'],
    ['git', 'import'],
    ['abandon', '@'],
    ['new', '-m', 'x'],
    ['describe', '-m', 'x'],
    ['edit'],
    ['rebase', '-r', '@'],
    ['duplicate', '@'],
    ['restore', 'f.txt'],
    ['squash'],
    ['undo'],
    ['redo'],
    ['commit', '-m', 'x'],
    ['bookmark', 'create', 'x'],
    ['bookmark', 'delete', 'x'],
    ['bookmark', 'set', 'x'],
    ['tag', 'create', 'x'],
    ['workspace', 'add', 'ws'],
    ['log', '--config', 'ui.color=always'],
    ['log', '--config=ui.color=always'],
    ['log', '--config-file', '/tmp/x.toml'],
    ['log', '--ignore-immutable'],
    ['log', '--ignore-immutable=true'],
    ['log', '--at-op', 'abc123'],
    ['log', '--at-operation=abc123'],
    ['log', '--repository', '/tmp/x'],
    ['log', '--repository=/tmp/x'],
    ['log', '-R', '/tmp/x'],
    ['log', '-R/tmp/x'],
    ['log', '-R.'],
    ['log', '-R./x'],
    ['log', '-i'],
    ['log', '--interactive'],
    ['log', '--interactive=true'],
    ['log', '-gi'],
    ['diff', '--tool', 'vim'],
    ['log', '--editor', 'vim'],
    // Caller-supplied repository selection before the subcommand.
    ['-R', '/tmp/x', 'log'],
    ['--ignore-immutable', 'log'],
    ['log', 'bad' + String.fromCharCode(10) + 'arg'],
    ['log', 'bad' + String.fromCharCode(1) + 'arg'],
  ];
  for (const args of rejected) {
    test(`rejects ${JSON.stringify(args)}`, () => {
      expect(() => validateJjArgs(args)).toThrow(ReadOnlyViolation);
    });
  }

  test('runJj rejects writes and invalid roots before spawning', async () => {
    await expect(runJj('/tmp', ['git', 'push'])).rejects.toThrow(ReadOnlyViolation);
    await expect(runJj('/tmp', ['log', '--config', 'x=y'])).rejects.toThrow(ReadOnlyViolation);
    await expect(runJj('/tmp', ['log', '-R', '/tmp/other'])).rejects.toThrow(ReadOnlyViolation);
    await expect(runJj('', ['log'])).rejects.toThrow(ReadOnlyViolation);
    await expect(runJj('/tmp/bad' + String.fromCharCode(10) + 'root', ['log']))
      .rejects.toThrow(ReadOnlyViolation);
  });

  test('jjAvailable returns a version string or null', async () => {
    const version = await jjAvailable();
    expect(version === null || /^\d+\.\d+/.test(version)).toBe(true);
  });
});

describe('jj meta guards', () => {
  const jjRepo: Repo = {
    id: 'jjrepo', name: 'jjrepo', kind: 'normal', worktreePath: '/tmp/jjrepo',
    gitDir: '/tmp/jjrepo/.git', commonDir: '/tmp/jjrepo/.git',
    isBare: false, parentId: null, relation: null, children: [], hasDashSegment: false,
    jj: {
      root: '/tmp/jjrepo', repoDir: '/tmp/jjrepo/.jj/repo',
      storeGitDir: '/tmp/jjrepo/.git', colocated: true,
    },
  };
  const plainRepo: Repo = { ...jjRepo, id: 'plain', name: 'plain', jj: undefined };

  test('isJjRepo reflects the jj field', () => {
    expect(isJjRepo(jjRepo)).toBe(true);
    expect(isJjRepo(plainRepo)).toBe(false);
  });

  // All of these short-circuit before spawning jj, so they are hermetic
  // even with no jj binary and no real repo behind the fake root above.
  test('invalid or non-jj inputs short-circuit to empty results', async () => {
    expect(await jjHead(plainRepo)).toBeNull();
    expect(await jjBookmarks(plainRepo)).toEqual([]);
    expect(await jjOpLog(plainRepo, 10)).toEqual([]);
    expect(await jjOpLog(jjRepo, 0)).toEqual([]);
    expect(await jjOpLog(jjRepo, Number.NaN)).toEqual([]);
    expect(await jjOpShow(plainRepo, 'abc123')).toBe('');
    expect(await jjOpShow(jjRepo, 'not-a-hex-op-id!')).toBe('');
    expect(await jjOpShow(jjRepo, '')).toBe('');
    expect(await jjEvolog(plainRepo, '@', 5)).toEqual([]);
    expect(await jjEvolog(jjRepo, '', 5)).toEqual([]);
    expect(await jjEvolog(jjRepo, '-r', 5)).toEqual([]);
    expect(await jjEvolog(jjRepo, 'bad' + String.fromCharCode(10) + 'rev', 5)).toEqual([]);
    expect(await jjEvolog(jjRepo, '@', 0)).toEqual([]);
    expect((await jjCommitMeta(plainRepo, ['a'.repeat(40)])).size).toBe(0);
    expect((await jjCommitMeta(jjRepo, ['not-hex', '@', ''])).size).toBe(0);
  });

  test('resolveJjRev leaves hex ids and unsafe revs to git / no-op', async () => {
    expect(await resolveJjRev(plainRepo, 'main')).toBeNull();
    expect(await resolveJjRev(jjRepo, 'a'.repeat(40))).toBeNull();
    expect(await resolveJjRev(jjRepo, '')).toBeNull();
    expect(await resolveJjRev(jjRepo, 'bad' + String.fromCharCode(10) + 'rev')).toBeNull();
  });
});

describe('jj discovery', () => {
  function appStateFor(root: string): AppState {
    const config = defaultConfig();
    config.root = root;
    return {
      config, repos: [], byId: new Map(), byWorktree: new Map(),
      cache: new LruCache<unknown>(1024 * 1024), fingerprintMemo: new Map(),
      lastScan: new Date(0), appJs: '', hljsJs: '', appCss: '', hljsCss: '',
      iconsSvg: '', fonts: {}, staticHash: '', meEmails: [], scanCount: 0,
    };
  }

  async function writeStore(repoDir: string, gitTarget: string | null): Promise<void> {
    await mkdir(join(repoDir, 'store'), { recursive: true });
    await writeFile(join(repoDir, 'store', 'type'), 'git');
    if (gitTarget !== null) await writeFile(join(repoDir, 'store', 'git_target'), gitTarget);
  }

  test('resolves colocated, secondary-workspace, non-colocated and fallback layouts', async () => {
    const base = await mkdtemp(join(tmpdir(), 'gitshelf-jjdiscover-'));
    try {
      const root = join(base, 'root');
      await mkdir(root, { recursive: true });

      // Colocated main workspace: `.jj/repo` is a directory and git_target
      // is relative to the store dir (the real jj layout).
      const mainDir = join(root, 'cojj');
      await mkdir(mainDir, { recursive: true });
      gitIn(mainDir, ['init', '-q', '-b', 'main']);
      await writeStore(join(mainDir, '.jj', 'repo'), '../../../.git');

      // Secondary workspace: `.jj/repo` is a file naming the main repo dir,
      // relative to `.jj` (no `.git` of its own in this fake layout).
      const wsDir = join(root, 'cojj-ws');
      await mkdir(join(wsDir, '.jj'), { recursive: true });
      await writeFile(join(wsDir, '.jj', 'repo'), '../../cojj/.jj/repo');

      // Non-colocated: no `.git` in the workspace; git_target is absolute
      // and points at a bare store outside the browsed root.
      const noncoDir = join(root, 'noncojj');
      await mkdir(noncoDir, { recursive: true });
      const storeGit = join(base, 'external-store.git');
      gitIn(base, ['init', '-q', '--bare', storeGit]);
      await writeStore(join(noncoDir, '.jj', 'repo'), storeGit);

      // Fallback layout: no git_target file, backing repo at store/git.
      const fallbackDir = join(root, 'fallbackjj');
      await writeStore(join(fallbackDir, '.jj', 'repo'), null);
      gitIn(join(fallbackDir, '.jj', 'repo', 'store'), ['init', '-q', '--bare', 'git']);

      // Non-git store type: not a jj repo, falls back to plain `.git`.
      const plainDir = join(root, 'plainjj');
      await mkdir(plainDir, { recursive: true });
      gitIn(plainDir, ['init', '-q', '-b', 'main']);
      await mkdir(join(plainDir, '.jj', 'repo', 'store'), { recursive: true });
      await writeFile(join(plainDir, '.jj', 'repo', 'store', 'type'), 'sqlite');

      const rootReal = await realpath(root);
      const state = appStateFor(rootReal);
      await discover(state);

      const colocated = state.byId.get('cojj');
      expect(colocated).toBeDefined();
      expect(isJjRepo(colocated!)).toBe(true);
      const realMain = await realpath(mainDir);
      expect(colocated!.jj!.root).toBe(realMain);
      expect(colocated!.jj!.repoDir).toBe(join(realMain, '.jj', 'repo'));
      expect(colocated!.jj!.storeGitDir).toBe(join(realMain, '.git'));
      expect(colocated!.jj!.colocated).toBe(true);

      const secondary = state.byId.get('cojj-ws');
      expect(secondary).toBeDefined();
      expect(isJjRepo(secondary!)).toBe(true);
      expect(secondary!.jj!.repoDir).toBe(colocated!.jj!.repoDir);
      expect(secondary!.jj!.storeGitDir).toBe(join(realMain, '.git'));
      expect(secondary!.jj!.colocated).toBe(false);

      const nonco = state.byId.get('noncojj');
      expect(nonco).toBeDefined();
      expect(isJjRepo(nonco!)).toBe(true);
      expect(nonco!.jj!.storeGitDir).toBe(storeGit);
      expect(nonco!.jj!.colocated).toBe(false);
      expect(nonco!.gitDir).toBe(storeGit);

      const fallback = state.byId.get('fallbackjj');
      expect(fallback).toBeDefined();
      expect(isJjRepo(fallback!)).toBe(true);
      const realFallback = await realpath(fallbackDir);
      expect(fallback!.jj!.storeGitDir).toBe(join(realFallback, '.jj', 'repo', 'store', 'git'));
      expect(fallback!.jj!.colocated).toBe(false);

      const plain = state.byId.get('plainjj');
      expect(plain).toBeDefined();
      expect(isJjRepo(plain!)).toBe(false);
      expect(plain!.jj).toBeUndefined();
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  }, 60000);
});
