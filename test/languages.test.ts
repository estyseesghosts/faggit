/** Integration tests for computeLanguages against a synthetic repo. */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeLanguages } from '../src/git/stats';
import type { Repo } from '../src/context';

let dir = '';
let repo: Repo;

function git(args: string[]): void {
  const r = Bun.spawnSync(['git', ...args], {
    cwd: dir, stdout: 'pipe', stderr: 'pipe',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  });
  if (r.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${r.stderr.toString()}`);
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'gitshelf-langs-'));
  git(['init', '-q', '-b', 'main']);
  await writeFile(join(dir, 'main.rs'), 'fn main() {}\n'.repeat(100));
  await writeFile(join(dir, 'nonl.rs'), 'fn x() {}'); // no trailing newline: 1 line
  await writeFile(join(dir, 'a.lisp'), '(print 1)\n'.repeat(50));
  await writeFile(join(dir, 'run.sh'), '#!/bin/sh\necho hi\n');
  await chmod(join(dir, 'run.sh'), 0o755); // executable files must count
  await writeFile(join(dir, 'Makefile'), 'all:\n\techo hi\n');
  await writeFile(join(dir, 'empty.py'), '');
  await writeFile(join(dir, 'x.go'), 'package main\n');
  await writeFile(join(dir, 'x.rb'), 'puts 1\n');
  await writeFile(join(dir, 'x.php'), '<?php\n');
  await writeFile(join(dir, 'x.lua'), 'print(1)\n');
  await writeFile(join(dir, 'x.zig'), 'pub fn main() {}\n');
  await writeFile(join(dir, 'x.nim'), 'echo 1\n');
  await writeFile(join(dir, 'README.md'), 'docs\n'.repeat(1000));
  await writeFile(join(dir, 'big.json'), '{"x":1}\n'.repeat(100));
  await writeFile(join(dir, 'photo.png'), Buffer.alloc(5000));
  await writeFile(join(dir, '.gitignore'), 'target/\n');
  git(['add', '-A']);
  git(['-c', 'user.email=ada@example.com', '-c', 'user.name=Ada Dev', 'commit', '-q', '-m', 'init']);
  repo = {
    id: 'langs', name: 'langs', kind: 'normal', worktreePath: dir,
    gitDir: join(dir, '.git'), commonDir: join(dir, '.git'),
    isBare: false, parentId: null, relation: null, children: [], hasDashSegment: false,
  };
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('computeLanguages', () => {
  test('bar percentages are renormalized over bar bytes and sum to 100.0', async () => {
    const r = await computeLanguages(repo, 'HEAD');
    // Bar bytes: Rust 1309 + Lisp 500 + Shell 18 + Zig 17 + Makefile 14 + Go 13
    //   + Lua 9 + Nim/Ruby 7+7 + PHP 6 + Python 0 = 1900.
    expect(r.totalBytes).toBe(1900);
    expect(Math.round(r.bar.reduce((s, l) => s + l.pct, 0) * 10) / 10).toBe(100);
    expect(r.bar[0]?.name).toBe('Rust');
    // 1309/1900 = 68.9; the +0.1 rounding residual folds into the largest entry.
    expect(r.bar[0]?.pct).toBe(69);
  });

  test('counts lines per language (incl. exec files and unterminated last line)', async () => {
    const r = await computeLanguages(repo, 'HEAD');
    const byName = new Map([...r.bar, ...r.below].map((l) => [l.name, l]));
    expect(byName.get('Rust')?.lines).toBe(101);
    expect(byName.get('Common Lisp')?.lines).toBe(50);
    expect(byName.get('Shell')?.lines).toBe(2);
    expect(byName.get('Makefile')?.lines).toBe(2);
    // The empty Python file lands in the aggregated Other bucket (5 files);
    // it still counts as a file with 0 lines (bucket lines stay 4).
  });

  test('aggregates languages past the top 6 into Other with summed lines', async () => {
    const r = await computeLanguages(repo, 'HEAD');
    expect(r.bar).toHaveLength(7);
    const other = r.bar[r.bar.length - 1];
    expect(other?.name).toBe('Other');
    expect(other?.bytes).toBe(29); // Lua 9 + Nim 7 + Ruby 7 + PHP 6 + Python 0
    expect(other?.files).toBe(5);
    expect(other?.lines).toBe(4);
    expect(other?.pct).toBe(1.5); // 29/1900 recomputed from bytes
  });

  test('data/prose/binary stay below the bar with tracked-share percentages', async () => {
    const r = await computeLanguages(repo, 'HEAD');
    const byName = new Map(r.below.map((l) => [l.name, l]));
    expect(byName.has('Markdown')).toBe(true);
    expect(byName.get('Markdown')?.lines).toBe(1000);
    expect(byName.has('Ignore List')).toBe(true);
    expect(r.bar.some((l) => l.name === 'Ignore List')).toBe(false);
    // Binary file: bytes counted below, lines unknown.
    expect(byName.get('Other')?.bytes).toBe(5000);
    expect(byName.get('Other')?.lines).toBeNull();
    // Markdown pct is its share of all counted bytes (1900 bar + 10808 below).
    expect(byName.get('Markdown')?.pct).toBe(39.3);
    expect(r.belowBytes).toBe(5000 + 800 + 5000 + 8);
  });

  test('countLines:false skips the grep pass but keeps percentages', async () => {
    const r = await computeLanguages(repo, 'HEAD', { countLines: false });
    expect(r.bar[0]?.lines).toBeNull();
    expect(r.bar[0]?.pct).toBe(69);
  });
});
